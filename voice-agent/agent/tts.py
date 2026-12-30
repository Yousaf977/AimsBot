"""Text-to-speech.

`SpeechEngine` is the swappable interface: give it text and a language, get 16-bit mono PCM back.
`VoiceTTSService` plugs an engine (plus an optional fallback engine) into Pipecat, picks the
language of each sentence from its script, and caches short fixed lines.
Phase 2 adds a cloned-voice engine; it only has to implement `synthesize`.
"""

from __future__ import annotations

import asyncio
import io
import re
import time
from .rules import second_question
from collections import OrderedDict
from collections.abc import AsyncGenerator
from dataclasses import dataclass

import av
import edge_tts
import numpy as np
from loguru import logger
from pipecat.frames.frames import ErrorFrame, Frame, TTSAudioRawFrame, TTSSpeakFrame
from pipecat.services.settings import TTSSettings
from pipecat.services.tts_service import TTSService

from . import lang as langmod
from .edge_fast import POOL
from .urdu import speakable_ur
from . import voice_bank


@dataclass
class Audio:
    pcm: bytes  # 16-bit little-endian mono
    sample_rate: int


class SpeechEngine:
    name = "base"

    sample_rate = 24000

    async def synthesize(self, text: str, lang: str) -> Audio:  # pragma: no cover - interface
        raise NotImplementedError

    async def stream(self, text: str, lang: str) -> AsyncGenerator[bytes, None]:
        """PCM chunks at `sample_rate` as soon as they are ready. Default: the whole sentence at once."""
        audio = await self.synthesize(text, lang)
        self.sample_rate = audio.sample_rate
        yield audio.pcm


def decode_to_pcm(data: bytes, sample_rate: int = 24000) -> Audio:
    """Decode MP3/WAV/OGG bytes to mono 16-bit PCM at `sample_rate`."""
    out = bytearray()
    with av.open(io.BytesIO(data)) as container:
        resampler = av.AudioResampler(format="s16", layout="mono", rate=sample_rate)
        for frame in container.decode(audio=0):
            for res in resampler.resample(frame):
                out += res.to_ndarray().astype(np.int16).tobytes()
        for res in resampler.resample(None):
            out += res.to_ndarray().astype(np.int16).tobytes()
    return Audio(bytes(out), sample_rate)


class Mp3StreamDecoder:
    """Decodes MP3 bytes as they arrive, so playback can start before the sentence is complete."""

    def __init__(self, sample_rate: int = 24000):
        self.codec = av.CodecContext.create("mp3", "r")
        self.resampler = av.AudioResampler(format="s16", layout="mono", rate=sample_rate)

    def feed(self, data: bytes | None) -> bytes:
        out = bytearray()
        for packet in self.codec.parse(data):  # parse(None) flushes the parser
            for frame in self.codec.decode(packet):
                for res in self.resampler.resample(frame):
                    out += res.to_ndarray().astype(np.int16).tobytes()
        if data is None:
            for res in self.resampler.resample(None):
                out += res.to_ndarray().astype(np.int16).tobytes()
        return bytes(out)


class SilenceTrimmer:
    """Edge puts silence before and after every sentence; between two sentences that sounds slow. Keeps short gaps."""

    def __init__(self, rate: int, lead: float = 0.03, tail: float = 0.22, level: int = 250):
        self.lead, self.tail, self.level = int(rate * lead), int(rate * tail), level
        self.started, self.held = False, np.zeros(0, np.int16)

    def feed(self, pcm: bytes) -> bytes:
        x = np.concatenate([self.held, np.frombuffer(pcm, np.int16)])
        loud = np.flatnonzero(np.abs(x.astype(np.int32)) > self.level)
        if not loud.size:
            self.held = x if self.started else x[-self.lead:]
            return b""
        start = 0 if self.started else max(0, loud[0] - self.lead)
        self.started, end = True, loud[-1] + 1
        self.held = x[end:]
        return x[start:end].tobytes()

    def finish(self) -> bytes:
        return self.held[:self.tail].tobytes() if self.started else b""


class EdgeEngine(SpeechEngine):
    """Microsoft Edge neural voices through the free edge-tts library (no key)."""

    name = "edge"

    def __init__(self, voices: dict[str, list[str] | str], rate: str = "+0%", attempt_timeout: float = 4.0,
                 rates: dict[str, str] | None = None):
        # Each language may list several voices: the next one is tried if the first is slow or refused.
        self.voices = {k: ([v] if isinstance(v, str) else list(v)) for k, v in voices.items()}
        self.rate, self.rates = rate, rates or {}
        self.attempt_timeout = attempt_timeout

    async def _one(self, text: str, voice: str, lang: str = "") -> bytes:
        mp3 = bytearray()
        async for chunk in edge_tts.Communicate(text, voice, rate=self.rates.get(lang, self.rate), connect_timeout=3,
                                                receive_timeout=int(self.attempt_timeout) + 2, max_retries=0).stream():
            if chunk["type"] == "audio":
                mp3 += chunk["data"]
        if not mp3:
            raise RuntimeError(f"no audio from {voice}")
        return bytes(mp3)

    async def synthesize(self, text: str, lang: str) -> Audio:
        text, errors = speakable_ur(text) if lang == "ur" else text, []
        for voice in self.voices.get(lang) or self.voices["en"]:
            try:
                mp3 = await asyncio.wait_for(self._one(text, voice, lang), self.attempt_timeout)
                audio = await asyncio.to_thread(decode_to_pcm, mp3)
                trim = SilenceTrimmer(audio.sample_rate)
                return Audio(trim.feed(audio.pcm) + trim.finish(), audio.sample_rate)
            except Exception as e:  # noqa: BLE001
                errors.append(f"{voice}: {e.__class__.__name__}")
                logger.warning(f"edge-tts {voice} failed ({e.__class__.__name__}); trying the next voice")
        raise RuntimeError("all Edge voices failed: " + "; ".join(errors))

    async def stream(self, text: str, lang: str) -> AsyncGenerator[bytes, None]:
        text, errors = speakable_ur(text) if lang == "ur" else text, []
        voices = self.voices.get(lang) or self.voices["en"]
        for voice, fast in [(voices[0], True)] + [(v, False) for v in voices]:
            if fast:
                chunks = POOL.stream(text, voice, self.rates.get(lang, self.rate))  # connection already open
            else:
                chunks = edge_tts.Communicate(text, voice, rate=self.rates.get(lang, self.rate), connect_timeout=3,
                                              receive_timeout=int(self.attempt_timeout) + 2, max_retries=0).stream()
            decoder = Mp3StreamDecoder(self.sample_rate)
            trim = SilenceTrimmer(self.sample_rate)
            started = False
            try:
                deadline = time.monotonic() + self.attempt_timeout
                while True:
                    # Only the wait for the FIRST audio is limited; once speech flows, let it finish.
                    timeout = max(0.1, deadline - time.monotonic()) if not started else self.attempt_timeout + 4
                    try:
                        chunk = await asyncio.wait_for(chunks.__anext__(), timeout)
                    except StopAsyncIteration:
                        break
                    if fast:
                        chunk = {"type": "audio", "data": chunk}
                    if chunk["type"] != "audio":
                        continue
                    pcm = trim.feed(decoder.feed(chunk["data"]))
                    if pcm:
                        started = True
                        yield pcm
                tail = trim.feed(decoder.feed(None)) + trim.finish()
                if tail:
                    started = True
                    yield tail
                if started:
                    return
                raise RuntimeError(f"no audio from {voice}")
            except Exception as e:  # noqa: BLE001
                if started:
                    raise  # half a sentence already played; don't restart it in another voice
                errors.append(f"{voice}: {e.__class__.__name__}")
                logger.warning(f"edge-tts {voice} failed ({e.__class__.__name__}); trying the next voice")
            finally:
                await chunks.aclose()
        raise RuntimeError("all Edge voices failed: " + "; ".join(errors))


class GeminiEngine(SpeechEngine):
    """Gemini text-to-speech (free tier of the Gemini API key). Slower (~3-4 s), used as a backup."""

    name = "gemini"

    def __init__(self, api_key: str, model: str = "gemini-3.8-flash-lite-tts", voice: str = "Kore"):
        self.api_key, self.model, self.voice = api_key, model, voice

    async def synthesize(self, text: str, lang: str) -> Audio:
        import base64

        import httpx

        body = {"contents": [{"parts": [{"text": text}]}],
                "generationConfig": {"responseModalities": ["AUDIO"],
                                     "speechConfig": {"voiceConfig": {"prebuiltVoiceConfig": {"voiceName": self.voice}}}}}
        async with httpx.AsyncClient(timeout=15) as client:
            r = await client.post(f"https://generativelanguage.googleapis.com/v1beta/models/{self.model}:generateContent",
                                  json=body, headers={"x-goog-api-key": self.api_key})
        r.raise_for_status()
        pcm = base64.b64decode(r.json()["candidates"][0]["content"]["parts"][0]["inlineData"]["data"])
        return Audio(pcm, 24000)


ANYTHING_ELSE_RE = re.compile(r"^(is there |do you have |can i help you with |would you like )?any(thing| other)\b[^.?!]{0,60}\b(else|questions?)\b[^.?!]*\?$|^anything else\b[^.?!]*\?$", re.I)


class VoiceTTSService(TTSService):
    """Pipecat TTS service around a primary engine with an automatic fallback."""

    _shared_cache: OrderedDict[tuple[str, str], Audio] = OrderedDict()
    _primary_down_until = 0.0  # shared: the cloned voice server is unreachable until then
    _primary_fails = 0         # shared: failures in a row

    def __init__(self, primary: SpeechEngine, fallback: SpeechEngine | None = None, *,
                 default_lang: str = "ur", primary_timeout: float = 4.0, cache_size: int = 64, **kwargs):
        # max_consecutive_zero_audio_contexts=0: a reply we deliberately do not speak ([silent], on hold, a
        # repeated line) is not a broken voice. Pipecat's default (3) switched the voice off for the rest of a call.
        super().__init__(push_start_frame=True, push_stop_frames=True, max_consecutive_zero_audio_contexts=0,
                         settings=TTSSettings(model=None, voice=primary.name, language=None), **kwargs)
        self.primary, self.fallback = primary, fallback
        self.default_lang = default_lang
        self.primary_timeout = primary_timeout
        self._cache = VoiceTTSService._shared_cache  # shared by every call in this process
        self.down_secs = 20.0  # after 2 primary failures in a row, skip it this long instead of waiting each sentence
        self._cache_size = cache_size
        self.last_lang = default_lang
        self.last_audio_at = 0.0  # time.monotonic() when the last sentence started playing
        self.muted = False  # set by the call while the candidate has put us on hold and talks to someone else
        self.silent_fallback: str | None = None  # spoken instead of [silent] when the candidate clearly spoke to us
        self.turn_raw: list[str] = []  # every reply text given to the voice since the candidate last spoke
        self.last_text_at = 0.0   # time.monotonic() when the last answer text reached this service

    def can_generate_metrics(self) -> bool:
        return True

    def _primary_ok(self) -> bool:
        return time.monotonic() >= VoiceTTSService._primary_down_until

    def _mark_primary_down(self, e: Exception) -> None:
        if "English-only" in str(e):  # an Urdu sentence: the free Urdu voice says it, the HR voice is fine
            return
        VoiceTTSService._primary_fails += 1
        if VoiceTTSService._primary_fails < 2:  # one slow sentence is not an outage
            logger.warning(f"TTS {self.primary.name} failed once ({e.__class__.__name__}: {e}); free voice for this sentence")
            return
        VoiceTTSService._primary_down_until = time.monotonic() + self.down_secs
        logger.warning(f"TTS {self.primary.name} failed ({e.__class__.__name__}: {e}); "
                       f"using {self.fallback.name if self.fallback else 'nothing'} for {self.down_secs:.0f}s")

    async def _fallback_audio(self, text: str, lang: str) -> Audio:
        """The free voice, tried twice: one slow network moment must not cost the sentence."""
        text = speakable_ur(text) if lang == "ur" else text
        try:
            return await self.fallback.synthesize(text, lang)
        except Exception as e:  # noqa: BLE001
            logger.warning(f"TTS {self.fallback.name} failed once ({e}); retrying")
            return await self.fallback.synthesize(text, lang)

    async def speak_audio(self, text: str, timeout: float | None = None) -> Audio:
        lang = langmod.script(text)  # the voice must match the letters, e.g. Roman Urdu -> en-IN voice
        key = (lang, text.strip())
        if key in self._cache:
            self._cache.move_to_end(key)
            return self._cache[key]
        checked = voice_bank.get(text) if lang == "en" and self._primary_ok() and self.primary.name == "cloned" else None
        if checked:  # no GPU work at call start, and never the free voice for these
            return Audio(*checked)
        started = time.perf_counter()
        try:
            if self.fallback and not self._primary_ok():
                raise RuntimeError("primary marked down")
            coro = self.primary.synthesize(text, lang)
            limit = timeout or self.primary_timeout
            audio = await (asyncio.wait_for(coro, limit) if limit else coro)
            engine = self.primary.name
            VoiceTTSService._primary_fails = 0
        except Exception as e:  # noqa: BLE001 - any engine failure falls back
            if not self.fallback:
                raise
            if self._primary_ok():
                self._mark_primary_down(e)
            audio = await self._fallback_audio(text, lang)
            engine = self.fallback.name
        logger.info(f"TTS {engine} [{lang}] {time.perf_counter() - started:.2f}s: {text[:60]}")
        if len(text) <= 160 and engine == self.primary.name:  # never keep a fallback voice in the cache
            self._cache[key] = audio
            if len(self._cache) > self._cache_size:
                self._cache.popitem(last=False)
        return audio

    async def warm(self, texts: list[str]) -> None:
        """Pre-generate fixed lines (greeting, goodbye) so they play instantly."""
        for t in texts:
            lang = langmod.script(t)
            key = (lang, t.strip())
            if key in self._cache or (lang == "en" and self.primary.name == "cloned" and voice_bank.get(t)):
                continue
            try:  # not through speak_audio: a slow line here must not switch the live call to the free voice
                self._cache[key] = await asyncio.wait_for(self.primary.synthesize(t, lang), 15)
            except Exception as e:  # noqa: BLE001
                logger.warning(f"Could not pre-generate '{t[:30]}': {e!r}")

    async def _pcm_chunks(self, text: str) -> AsyncGenerator[tuple[bytes, int], None]:
        """(pcm, sample_rate) chunks: cache, else the primary engine streaming, else the fallback."""
        lang = langmod.script(text)
        key = (lang, text.strip())
        if key in self._cache:
            self._cache.move_to_end(key)
            yield self._cache[key].pcm, self._cache[key].sample_rate
            return
        checked = voice_bank.get(text) if lang == "en" and self._primary_ok() and self.primary.name == "cloned" else None
        if checked:  # made earlier and checked by ear (Whisper): right words, no waiting
            logger.info(f"TTS bank: {text[:60]}")
            yield checked
            return
        started, got, engine = time.perf_counter(), bytearray(), self.primary
        first_at = None
        try:
            if self.fallback and not self._primary_ok():
                raise RuntimeError("primary marked down")
            agen = self.primary.stream(text, lang)
            while True:
                try:
                    if self.primary_timeout and not got:
                        pcm = await asyncio.wait_for(agen.__anext__(), self.primary_timeout)
                    else:
                        pcm = await agen.__anext__()
                except StopAsyncIteration:
                    break
                if first_at is None:
                    first_at = time.perf_counter() - started
                    VoiceTTSService._primary_fails = 0
                got += pcm
                yield pcm, self.primary.sample_rate
        except Exception as e:  # noqa: BLE001 - any engine failure falls back
            if got or not self.fallback:
                raise
            if self._primary_ok():
                self._mark_primary_down(e)
            engine = self.fallback
            audio = await self._fallback_audio(text, lang)
            first_at = time.perf_counter() - started
            got = bytearray(audio.pcm)
            yield audio.pcm, audio.sample_rate
        rate = engine.sample_rate if engine is self.primary else 24000
        logger.info(f"TTS {engine.name} [{lang}] first audio {first_at or 0:.2f}s, "
                    f"done {time.perf_counter() - started:.2f}s: {text[:60]}")
        if len(text) <= 160 and got and engine is self.primary:  # never keep a fallback voice in the cache
            self._cache[key] = Audio(bytes(got), rate)
            if len(self._cache) > self._cache_size:
                self._cache.popitem(last=False)

    async def push_filler(self, text: str, since: float) -> bool:
        """Play a ready-made filler ("Okay.") while the answer is prepared, only if no answer text has come yet.

        It goes through this service's own queue as a TTSSpeakFrame that is not added to the chat history.
        (Pushing its audio straight out, as before, made Pipecat lose the AI's real reply from the history.)
        If the answer text arrives first, run_tts skips the filler, so it never plays after an answer.
        """
        if self.last_text_at >= since or self._cache.get((langmod.script(text), text.strip())) is None:
            return False
        self._filler = (text.strip(), since)
        await self.queue_frame(TTSSpeakFrame(text, append_to_context=False))
        return True

    @staticmethod
    def clean_spoken(text: str) -> str:
        """Drop what must never be read aloud: tool calls or JSON an LLM wrote as text
        ("*request_hr_callback*{...}", "{"reason": ...}"), markdown stars and code fences."""
        # A weak model once sent dozens of invisible characters between words (live 2026-12-29 21:25).
        text = re.sub(r"[\u200b\u200e\u200f\u2060\ufeff\u00ad]", "", text)
        text = re.sub(r"[\s\u00a0\u2000-\u200a\u202f\u205f\u3000]+", " ", text)
        text = re.sub(r"\[\s*silent\s*\]|<\s*silent\s*>|\(\s*silent\s*\)", "", text, flags=re.I)
        m = re.search(r"\*{1,2}[A-Za-z_]+\*{1,2}\s*[({]|\b[a-z]+_[a-z_]+\s*[({]|[{}]|```|<\|?tool|function_call", text)
        if m:
            text = text[:m.start()]
        return re.sub(r"[*_#`]+", "", text).strip()

    _recent: list = []  # (time, word set) of sentences spoken lately
    check_line = None   # set by the call: corrects or drops a sentence that is not true
    _turn_no = 0        # caller turns so far
    _else_turn = 0      # caller turn in which "Anything else?" was last said (0: not in the first 5 turns)

    def new_turn(self) -> None:
        """The candidate spoke: if they ask again, the same answer may be said again."""
        type(self)._recent = []
        self.turn_raw = []
        self._turn_no += 1

    def is_repeat(self, text: str, window: float = 20.0) -> bool:
        """True when the same sentence (or nearly) was spoken a moment ago. The AI sometimes says a line before
        calling a tool and then again after it ("HR will call you back ... HR will call you back")."""
        words = set(re.findall(r"[a-z0-9']+", text.lower()))
        now = time.monotonic()
        type(self)._recent = [(t, w) for t, w in self._recent if now - t < window]
        if len(words) < 4:  # short words like "Okay." may repeat
            return False
        for _, w in self._recent:
            if len(words & w) / max(1, len(words | w)) >= 0.7:
                return True
        self._recent.append((now, words))
        return False

    async def run_tts(self, text: str, context_id: str) -> AsyncGenerator[Frame, None]:
        filler = getattr(self, "_filler", None)
        is_filler = filler is not None and text.strip() == filler[0]
        if is_filler:
            self._filler = None
            if self.last_text_at >= filler[1] or self.muted:
                return  # the answer already started (or we are on hold): no filler
        raw = text
        if not is_filler:
            self.turn_raw.append(raw.strip())
        text = self.clean_spoken(text)
        if text.strip() and not is_filler and self.check_line:
            checked = self.check_line(text)
            if checked != text:
                logger.warning(f"corrected before speaking: {text[:100]!r} -> {checked[:100]!r}")
                text = self.turn_raw[-1] = checked
                if not checked:
                    return
        if not text.strip():
            if self.silent_fallback and not self.muted and re.search(r"silent", raw, re.I):
                text, self.silent_fallback = self.silent_fallback, None  # they spoke to us: never stay quiet
                logger.info(f"[silent] overruled, said: {text}")
            else:
                return
        if self.muted:
            logger.info(f"on hold, not spoken: {text[:80]}")
            return
        if not is_filler and ANYTHING_ELSE_RE.match(text.strip()):
            # tacked onto an answer it sounds robotic: allowed alone, or once in a while
            if len(self.turn_raw) > 1 and self._turn_no - self._else_turn < 6:
                logger.info(f"skipped: {text[:60]}")
                return
            self._else_turn = self._turn_no
        if not is_filler and second_question(text, self.turn_raw[:-1]):
            logger.info(f"skipped a second question: {text[:80]}")
            self.turn_raw[-1] = ""
            return
        if self.is_repeat(text):
            logger.info(f"skipped a repeated sentence: {text[:80]}")
            return
        if not is_filler:
            self.last_text_at = time.monotonic()
        await self.start_tts_usage_metrics(text)
        queue: asyncio.Queue = asyncio.Queue()
        state = {"rate": 24000}

        async def produce():
            try:
                async for pcm, rate in self._pcm_chunks(text):
                    state["rate"] = rate
                    await queue.put(pcm)
                await queue.put(None)
            except Exception as e:  # noqa: BLE001
                await queue.put(e)

        task = asyncio.create_task(produce())
        first = await queue.get()
        self.last_audio_at = time.monotonic()
        if isinstance(first, Exception) or first is None:
            await task
            if isinstance(first, Exception):
                logger.error(f"TTS failed completely: {first!r}")
                yield ErrorFrame(error=f"TTS failed: {first!r}")
            return
        if getattr(self, "metrics", None):
            self.metrics.audio_started(is_filler)

        async def chunks():
            item = first
            step = self.chunk_size
            while item is not None:
                if isinstance(item, Exception):
                    logger.error(f"TTS stopped mid-sentence: {item!r}")
                    return
                for i in range(0, len(item), step):
                    yield item[i:i + step]
                item = await queue.get()

        try:
            async for frame in self._stream_audio_frames_from_iterator(
                    chunks(), in_sample_rate=state["rate"], context_id=context_id):
                await self.stop_ttfb_metrics()
                yield frame
        finally:
            task.cancel()
