"""Speech-to-text that keeps working when a free quota runs out.

Groq's free tier allows only ~100 transcriptions a day PER MODEL (whisper-large-v3 and
whisper-large-v3-turbo each), shared with the WhatsApp bot. This service tries, in order:
  every Groq key (GROQ_STT_KEYS, comma separated, plus GROQ_API_KEY) x every model in stt.models,
  then Gemini (GEMINI_API_KEY) as a last resort.
A source that answers 429 is skipped until Groq's retry-after has passed. If everything fails,
an empty transcript is returned and `on_all_failed` is called (the agent asks to repeat),
so the call is not ended.
"""
from __future__ import annotations

import io
import os
import re
import time
import wave
from pathlib import Path
from types import SimpleNamespace

import numpy as np

from loguru import logger
from openai import AsyncOpenAI, RateLimitError
from pipecat.services.groq.stt import GroqSTTService

GROQ_URL = "https://api.groq.com/openai/v1"
GEMINI_PROMPT = ("Transcribe this phone-call audio exactly as spoken. Urdu or Hindi speech in Urdu script, "
                 "English words in English. Output only the transcript. If there is no clear speech, output nothing.")


GPU_URL_FILE = Path(__file__).resolve().parents[1] / "data" / "stt_gpu_url.txt"  # written when the Kaggle server is up


def gpu_source():
    """Read for every call, so the server can start or stop without a restart of the bot."""
    key = os.getenv("STT_GPU_KEY")
    try:
        url = GPU_URL_FILE.read_text(encoding="utf-8").strip()
    except OSError:
        return None
    if not (key and url.startswith("https://")):
        return None
    return ("gpu", AsyncOpenAI(api_key=key, base_url=url + "/v1", timeout=3.0, max_retries=0,
                               default_headers={"bypass-tunnel-reminder": "1"}), "whisper-large-v3")


def boost_quiet(wav_bytes: bytes, target: float = 0.7, max_gain: float = 12.0) -> bytes:
    """Raise a quiet recording (soft voice, far mic) toward a normal level before transcription."""
    try:
        with wave.open(io.BytesIO(wav_bytes)) as w:
            params, frames = w.getparams(), w.readframes(w.getnframes())
        if params.sampwidth != 2:
            return wav_bytes
        x = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
        peak = float(np.percentile(np.abs(x), 99.9)) if x.size else 0.0
        if peak <= 0 or peak >= target:
            return wav_bytes
        y = np.clip(x * min(max_gain, target / peak), -1.0, 1.0)
        out = io.BytesIO()
        with wave.open(out, "wb") as w:
            w.setparams(params)
            w.writeframes((y * 32767).astype(np.int16).tobytes())
        return out.getvalue()
    except Exception:  # noqa: BLE001 - never block a transcription on this
        return wav_bytes


UNSURE = -0.45  # Whisper's average log-probability; below this the Urdu text may be a translation


def confidence(result) -> float:
    lps = [seg["avg_logprob"] if isinstance(seg, dict) else seg.avg_logprob for seg in (getattr(result, "segments", None) or [])]
    return min(lps) if lps else 0.0


def is_english(result, other: float) -> bool:
    text = (result.text or "").strip()
    return ((getattr(result, "language", "") or "").lower() in ("english", "en") and text.isascii()
            and len(text.split()) >= 2 and confidence(result) > max(-0.5, other))


from agent.background import write_later  # noqa: E402


# After "What time can you come?" the answer is a time or a day: tell Whisper so (it wrote "سات بجے" as "ساعت وجہ").
ASKED_WHEN_RE = re.compile(r"what time|which day|is that right|can you come|yes or no|کس دن|کس وقت|کتنے بجے|ٹھیک ہے؟", re.I)
TIME_HINT = ("جی، ہاں، نہیں۔ چار بجے، پانچ بجے، چھ بجے، سات بجے، آٹھ بجے، نو بجے، شام سات بجے، 7 PM، پیر، منگل، بدھ، جمعرات، جمعہ، ہفتہ۔ "
             "میں آ جاؤں گا، میں نہیں آ سکتا، فری ہوں، انٹرویو۔")


class MultiSTTService(GroqSTTService):
    last_bot = ""  # the agent's last line, set by the call

    def __init__(self, *, keys: list[str], models: list[str], gemini_key: str | None = None,
                 gemini_model: str = "gemini-3.5-flash-lite", **kwargs):
        super().__init__(api_key=keys[0], **kwargs)
        self._sources = [(f"groq#{i + 1}:{m}", AsyncOpenAI(api_key=k, base_url=GROQ_URL), m)
                         for i, k in enumerate(keys) for m in models]
        gpu = gpu_source()  # our own Whisper on Kaggle's free GPU: no daily limit, tried first
        if gpu:
            self._sources.insert(0, gpu)
        self._blocked: dict[str, float] = {}
        self._gemini = None
        if gemini_key:
            from google import genai
            self._gemini = genai.Client(api_key=gemini_key)
        self._gemini_model = gemini_model
        self.on_all_failed = None  # async callable, set by the call

    @classmethod
    def from_settings(cls, s, **kwargs) -> "MultiSTTService":
        keys = [k.strip() for k in (os.getenv("GROQ_STT_KEYS", "") + "," + (s.env("GROQ_API_KEY") or "")).split(",")
                if k.strip()]
        keys = list(dict.fromkeys(keys))  # unique, order kept
        models = s.get("stt.models") or [s.get("stt.model", "whisper-large-v3"), "whisper-large-v3-turbo"]
        return cls(keys=keys, models=list(dict.fromkeys(models)), gemini_key=os.getenv("GEMINI_API_KEY"),
                   gemini_model=s.get("llm.gemini_model", "gemini-3.5-flash-lite"), **kwargs)

    record_dir: str | None = None  # set by the call: save each caller clip + its transcript (test calls only)

    async def _transcribe(self, audio: bytes):
        t = time.perf_counter()
        result = await self._transcribe_sources(audio)
        if self.record_dir:
            write_later(self._record, audio, getattr(result, "text", "") or "", time.perf_counter() - t)
        return result

    def _record(self, audio: bytes, text: str, secs: float) -> None:
        """One wav per caller turn and a manifest line: the material for the STT benchmark (phase C)."""
        import json
        os.makedirs(self.record_dir, exist_ok=True)
        n = len([f for f in os.listdir(self.record_dir) if f.endswith(".wav")]) + 1
        name = f"turn_{n:03d}.wav"
        with open(os.path.join(self.record_dir, name), "wb") as f:
            f.write(audio)  # already a wav (Pipecat hands Whisper services a wav file)
        with open(os.path.join(self.record_dir, "manifest.jsonl"), "a", encoding="utf-8") as f:
            f.write(json.dumps({"file": name, "stt_text": text, "stt_secs": round(secs, 2),
                                "t": time.strftime("%Y-%m-%d %H:%M:%S"), "correct_text": ""}, ensure_ascii=False) + "\n")

    async def _english_if_unsure(self, audio: bytes, heard):
        """Locked to Urdu, Whisper TRANSLATES English speech: "Yes, I am interested" became "ہاں، محبت ہے" (live
        2026-12-29). It is unsure when it does that (-0.55 to -0.72; real Urdu -0.12 to -0.41), so only then listen
        again without the lock, and keep that only if it is confident English."""
        if self._settings.language != "ur" or confidence(heard) > UNSURE or not (heard.text or "").strip():
            return heard
        now = time.time()
        for name, client, model in sorted(self._sources, key=lambda x: (x[0] != "gpu", "turbo" not in x[0])):  # turbo has quota to spare
            if self._blocked.get(name, 0) > now:
                continue
            try:
                again = await client.audio.transcriptions.create(file=("audio.wav", audio, "audio/wav"), model=model,
                                                                 response_format="verbose_json", timeout=2.0)
            except Exception as e:  # noqa: BLE001 - the Urdu text is still there
                logger.warning(f"STT second listen failed: {e.__class__.__name__}")
                return heard
            if is_english(again, confidence(heard)):
                logger.info(f"STT: English, not Urdu: {heard.text.strip()!r} -> {again.text.strip()!r}")
                return again
            return heard
        return heard

    async def _transcribe_sources(self, audio: bytes):
        audio = boost_quiet(audio)
        now = time.time()
        for name, client, model in self._sources:
            if self._blocked.get(name, 0) > now:
                continue
            kw = {"file": ("audio.wav", audio, "audio/wav"), "model": model, "language": self._settings.language}
            hint = TIME_HINT if ASKED_WHEN_RE.search(self.last_bot) else self._settings.prompt
            if hint:
                kw["prompt"] = hint
            t0 = time.perf_counter()
            try:
                heard = await client.audio.transcriptions.create(**kw, response_format="verbose_json")
                logger.info(f"STT {name} {time.perf_counter() - t0:.2f}s")
                return await self._english_if_unsure(audio, heard)
            except RateLimitError as e:
                wait = 600.0
                try:
                    wait = float(e.response.headers.get("retry-after", wait))
                except Exception:  # noqa: BLE001
                    pass
                self._blocked[name] = now + wait
                logger.warning(f"STT {name} quota used up; skipping it for {wait / 60:.0f} min")
            except Exception as e:  # noqa: BLE001 - network etc.: try the next source
                if name == "gpu":
                    self._blocked[name] = now + 60  # gone or slow: do not lose 3 seconds on every turn
                logger.warning(f"STT {name} failed: {e!r}")
        if self._gemini and self._blocked.get("gemini", 0) <= now:
            try:
                from google.genai import types
                t = time.perf_counter()
                r = await self._gemini.aio.models.generate_content(
                    model=self._gemini_model,
                    contents=[types.Part.from_bytes(data=audio, mime_type="audio/wav"), GEMINI_PROMPT])
                logger.info(f"STT gemini {time.perf_counter() - t:.2f}s")
                return SimpleNamespace(text=(r.text or "").strip())
            except Exception as e:  # noqa: BLE001
                if "429" in str(e):
                    self._blocked["gemini"] = now + 300
                logger.warning(f"STT gemini failed: {e!r}")
        logger.error("STT: every source failed for this turn")
        if self.on_all_failed:
            await self.on_all_failed()
        return SimpleNamespace(text="")
