"""Builds and runs one call. Shared by the web call (Phase 1) and phone calls (Phase 3)."""

from __future__ import annotations

import asyncio
import re
import time
import os
from agent import open_questions
from agent.recorder import make_recorder
from agent.turns import RealSpeechStart, TurnStop
from typing import Any

from loguru import logger
from pipecat.audio.vad.silero import SileroVADAnalyzer
from pipecat.audio.vad.vad_analyzer import VADParams
from pipecat.frames.frames import EndFrame, LLMContextFrame, TranscriptionFrame, TTSSpeakFrame
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor
from pipecat.observers.error_observer import ErrorObserver
from pipecat.observers.user_bot_latency_observer import UserBotLatencyObserver

from agent.background import watch_stalls
from agent.metrics import CallMetrics
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.runner import PipelineRunner
from pipecat.pipeline.task import PipelineParams, PipelineTask
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.processors.aggregators.llm_response_universal import (
    LLMContextAggregatorPair,
    LLMUserAggregatorParams,
)
from pipecat.services.groq.stt import GroqSTTService
from pipecat.turns.user_stop.speech_timeout_user_turn_stop_strategy import SpeechTimeoutUserTurnStopStrategy
from pipecat.turns.user_turn_strategies import UserTurnStrategies
from pipecat.transcriptions.language import Language

from . import lang as langmod
from . import tools
from .booking import BookingError, Candidate, CrmBooking, JsonBooking
from .prompts import line, system_prompt
from .edge_fast import POOL
from .urdu import in_urdu
from .rules import URDU_NOTE, ReadyAnswers, normalise, true_claim, wants_urdu
from .settings import Settings
from .stt_multi import MultiSTTService
from .transcript import Transcript
from .tools import candidate_done
from .tts import ANYTHING_ELSE_RE, EdgeEngine, VoiceTTSService


# Whisper sometimes "hears" these on silence, breathing or line noise.
HALLUCINATIONS = {"موسیقی", "music", "[music]", "(music)", "♪", "thank you for watching", "thanks for watching",
                  "subscribe", "سبسکرائب", "شکریہ دیکھنے کے لیے", "...", "."}


SILENT_RE = re.compile(r"\[\s*silent\s*\]|<\s*silent\s*>|\(\s*silent\s*\)", re.I)
# Words a caller uses to someone else in the room (mother, father, child, sister). Not "bhai": callers say it to us.
SIDE_CUE_RE = re.compile(r"(امی|اماں|ابو|ابا|بیٹا|بیٹی|باجی|آپی|ammi|amma|abbu|abba|beta|beti|baji|appi)", re.I)
JOB_WORD_RE = re.compile(r"(انٹرویو|سیلری|تنخواہ|ٹائم|جاب|آفس|interview|salary|job|office|time)", re.I)
# "Wait a minute" from the candidate, and words that show they are talking to us again.
HOLD_RE = re.compile(r"(ایک منٹ|اک منٹ|ایک سیکنڈ|ہولڈ|رکیں|رکو|ٹھہریں|ek minute|ik minute|one minute|one second|hold|wait|ruko|rukain)", re.I)
BACK_RE = re.compile(r"(?<!\w)(جی|ہاں|ہیلو|سوری|بولیں|بولو|سنیں|hello|sorry|haan|han|ji|jee|bolen|bolo|yes|yeah|ok|okay)(?!\w)", re.I)
# Lines that are clearly meant for us ("hello?", "kya hua?", "sun rahe ho?"): never answered with silence.
TO_US_RE = re.compile(r"(kya hua|hua kya|کیا ہوا|ہوا کیا|سن رہے|سن رہی|sun rahe|sun rahi|سنائی|آواز|awaz|آپ بولیں|بات کریں|baat karo|کہاں ہیں|kahan ho)", re.I)
PROMISE_RE = re.compile(r"\bHR\b[^.?!]{0,40}\b(will|to)\s+(call|contact|get back|reach)|asked (the )?HR|ask (the|our) HR team", re.I)


class DropWhisperNoise(FrameProcessor):
    """Drops transcripts that are only a known Whisper hallucination, so noise is not taken as speech."""

    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        if isinstance(frame, TranscriptionFrame):
            clean = frame.text.strip().strip("۔.!?،, ").lower()
            if not clean or clean in HALLUCINATIONS or "موسیقی" in clean:  # "music": Whisper's noise word
                logger.info(f"Ignored Whisper noise transcript: {frame.text!r}")
                return
        await self.push_frame(frame, direction)


class ReadyAnswerGate(FrameProcessor):
    """Sits just before the AI: a plain question about salary, hours, address or holidays is answered from the FAQ
    at once, without an AI request. Everything else goes on to the AI."""

    def __init__(self, ready: ReadyAnswers, state: dict, transcript):
        super().__init__()
        self.ready, self.state, self.transcript, self.last = ready, state, transcript, None

    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        if isinstance(frame, LLMContextFrame) and direction == FrameDirection.DOWNSTREAM and not self.state.get("hold"):
            msgs = frame.context.get_messages()
            m = msgs[-1] if msgs else None
            if isinstance(m, dict) and m.get("role") == "user" and isinstance(m.get("content"), str):
                m["content"] = normalise(m["content"])
                self.state["urdu"] = wants_urdu(m["content"], self.state.get("urdu", False))
                if self.state["urdu"]:
                    said = in_urdu(self.ready.match(m["content"], normalise(self.state.get("last_bot", ""))) or "")
                    if said and said != self.last:
                        self.last = said
                        self.transcript.write("system", "ready answer from the FAQ (no AI request)")
                        await self.push_frame(TTSSpeakFrame(said), direction)
                        return
                    self.last = None
                    m["content"] += URDU_NOTE
                    await self.push_frame(frame, direction)
                    return
                answer = self.ready.match(m["content"], self.state.get("last_bot", ""))
                if answer and answer != self.last:  # asked again right away: they did not understand, let the AI reword it
                    self.last = answer
                    self.transcript.write("system", "ready answer from the FAQ (no AI request)")
                    await self.push_frame(TTSSpeakFrame(answer), direction)
                    return
                self.last = None
        await self.push_frame(frame, direction)


_LLM_DOWN: dict[str, float] = {}  # "provider:model" -> time it may be tried again (free quota used up)


def make_llm(s: Settings, provider: str | None = None, model: str | None = None):
    provider = provider or s.get("llm.provider", "gemini")
    temperature, max_tokens = s.get("llm.temperature", 0.3), s.get("llm.max_tokens", 160)
    if provider == "groq":
        from pipecat.services.groq.llm import GroqLLMService

        model = model or s.get("llm.groq_model")
        # "none" = answer straight away (qwen); gpt-oss models only know low/medium/high.
        effort = "low" if "gpt-oss" in model else (s.get("llm.groq_reasoning", "none") or None)
        svc = GroqLLMService(api_key=s.env("GROQ_API_KEY"), settings=GroqLLMService.Settings(
            model=model, temperature=temperature, max_completion_tokens=max_tokens, reasoning_effort=effort))
        # No silent retries: the openai client otherwise waits out Groq's 8,000 tokens/minute limit
        # (7+ s of silence). Failing fast lets the next model in the chain answer instead.
        svc._client = svc._client.with_options(max_retries=0)
        return svc
    from pipecat.services.google.llm import GoogleLLMService, GoogleThinkingConfig

    return GoogleLLMService(api_key=s.env("GEMINI_API_KEY"), settings=GoogleLLMService.Settings(
        model=model or s.get("llm.gemini_model"), temperature=temperature, max_tokens=max_tokens,
        thinking=GoogleThinkingConfig(thinking_level="minimal")))


def llm_chain(s: Settings) -> list[tuple[str, object]]:
    """[(label, service)] in failover order, skipping models whose free quota ran out recently."""
    names = s.get("llm.chain") or [f"{s.get('llm.provider', 'groq')}", s.get("llm.backup_provider") or ""]
    now, out = time.time(), []
    for n in filter(None, names):
        provider, _, model = n.partition(":")
        if _LLM_DOWN.get(n, 0) > now:
            continue
        try:
            out.append((n, make_llm(s, provider, model or None)))
        except Exception as e:  # noqa: BLE001 - e.g. missing key
            logger.warning(f"LLM {n} unavailable: {e!r}")
    return out or [(names[0], make_llm(s))]


def make_tts(s: Settings) -> VoiceTTSService:
    from .tts import GeminiEngine

    free = EdgeEngine(s.get("tts.free_voice.voices"), s.get("tts.free_voice.rate", "+0%"), rates=s.get("tts.free_voice.rates", {}) or {})
    gemini = None
    if s.get("tts.backup") == "gemini" and os.getenv("GEMINI_API_KEY"):
        gemini = GeminiEngine(os.getenv("GEMINI_API_KEY"), s.get("tts.gemini_model", "gemini-3.8-flash-lite-tts"))
    primary, fallback, timeout = free, gemini, None
    if s.get("tts.mode") == "cloned":
        try:
            from .tts_cloned import ClonedEngine  # Phase 2

            primary, fallback = ClonedEngine.from_settings(s), free
            timeout = float(s.get("tts.cloned.timeout_secs", 4.0))
        except Exception as e:  # noqa: BLE001 - no server address, etc.
            logger.warning(f"tts.mode is cloned but the cloned voice is not available ({e}); using the free voice.")
    return VoiceTTSService(primary, fallback, default_lang="en" if s.get("language.reply", "en") != "match" else s.get("language.greeting", "ur"), primary_timeout=timeout)


def make_booking(s: Settings):
    if s.get("call.booking_backend") == "json":
        return JsonBooking(s.root / "data")
    return CrmBooking(s.get("call.crm_base_url"), s.env("CRM_VOICE_AGENT_KEY"))


async def load_candidate(s: Settings, booking, candidate_id: str | None) -> Candidate:
    cid = candidate_id or str(s.get("call.candidate_id") or "")
    if cid and isinstance(booking, CrmBooking):
        try:
            return await booking.get_candidate(cid)
        except BookingError as e:
            logger.warning(f"Could not load candidate {cid} from the CRM ({e}); using the demo candidate.")
    d = s.get("call.demo_candidate", {})
    return Candidate(None, d.get("name", "Candidate"), d.get("phone", ""), d.get("city", "Faisalabad"),
                     d.get("role", "Business Sales Executive"))


async def run_call(transport, s: Settings, *, channel: str, candidate_id: str | None = None,
                   handle_sigint: bool = False) -> None:
    booking = make_booking(s)
    candidate = await load_candidate(s, booking, candidate_id)
    transcript = Transcript(s.path("logging.transcripts_dir", "logs/transcripts"), candidate.name, channel)
    reply_mode = s.get("language.reply", "en")
    greet_lang = "en" if reply_mode != "match" else s.get("language.greeting", "ur")
    state: dict[str, Any] = {"lang": greet_lang, "idle_count": 0, "ended": False}

    # Whisper must be told the language: Pipecat defaults to English, which makes Whisper
    # TRANSLATE Urdu speech into English. "ur" keeps Urdu/Hindi speech in Urdu script.
    # MultiSTTService: every Groq key x model (each has its own ~100/day free quota), then Gemini.
    stt = MultiSTTService.from_settings(s, settings=GroqSTTService.Settings(
        model=s.get("stt.model", "whisper-large-v3"), prompt=s.get("stt.hint"),
        language=Language(s.get("stt.language", "ur"))))
    chain = llm_chain(s)  # e.g. qwen -> gpt-oss-120b -> gpt-oss-20b -> gemini (each Groq model: own daily quota)
    llms = [svc for _, svc in chain]
    llm = llms[0]
    state["llm_i"] = 0
    tts = make_tts(s)

    greeting = line("greeting", greet_lang, name=candidate.name, role=candidate.role)

    async def ask_to_repeat():
        if not state.get("ended"):
            await task.queue_frames([TTSSpeakFrame(line("repeat", "ur" if state.get("urdu") else state["lang"]), append_to_context=False)])
    stt.on_all_failed = ask_to_repeat
    edge_ready = asyncio.create_task(POOL.keepalive())  # voice connections opened ahead, for this call only
    if hasattr(tts.primary, "keepalive") and not getattr(tts.primary, "_keepalive_task", None):
        tts.primary._keepalive_task = asyncio.create_task(tts.primary.keepalive())
    # Make the greeting now, while the call connects, so it plays at once (longer limit: cold start).
    greet_audio = asyncio.create_task(tts.speak_audio(greeting, timeout=8.0))
    slots = None
    try:
        data = await asyncio.wait_for(booking.open_days(candidate), 4.0)
        slots = {"walk_in_window": data.get("interviewWindow"), "open_days": tools.open_days_for_llm(data["days"])}
    except Exception as e:  # noqa: BLE001 - the AI then looks them up itself during the call
        logger.warning(f"open days not ready before the call: {e!r}")
    context = LLMContext(
        messages=[{"role": "system", "content": system_prompt(s.get("company.name"), candidate, s.faq_text(), s.get("language.reply", "en"), slots)},
                  {"role": "assistant", "content": greeting}],
        tools=tools.tools_schema(with_slots=not (slots and slots["open_days"])),
    )
    turn_stop = TurnStop(user_speech_timeout=float(s.get("vad.end_of_turn_secs", 0.5)))
    real_speech = RealSpeechStart(turn_stop)  # a cough, "oh" or echo no longer cuts the agent off (agent/turns.py)
    aggregators = LLMContextAggregatorPair(context, user_params=LLMUserAggregatorParams(
        # Pipecat's defaults (confidence 0.7, min_volume 0.6) ignore normal and soft voices: callers had to shout.
        vad_analyzer=SileroVADAnalyzer(params=VADParams(
            stop_secs=float(s.get("vad.stop_secs", 0.3)), confidence=float(s.get("vad.confidence", 0.55)),
            min_volume=float(s.get("vad.min_volume", 0.3)))),
        # A plain silence timer instead of Pipecat's default smart-turn ML model, which
        # took ~2.5 s per turn on this CPU. Turn ends after stop_secs + end_of_turn_secs of silence.
        user_turn_strategies=UserTurnStrategies(start=[real_speech], stop=[turn_stop]),
        user_idle_timeout=float(s.get("vad.idle_timeout_secs", 25)),
    ))
    for service in llms:
        tools.register(service, booking, candidate, transcript, state)
    brain = llm
    if len(llms) > 1:
        from pipecat.pipeline.llm_switcher import LLMSwitcher
        from pipecat.pipeline.service_switcher import ServiceSwitcherStrategyManual

        brain = LLMSwitcher(llms=llms, strategy_type=ServiceSwitcherStrategyManual)

    ready = ReadyAnswers(s.faq_text(), candidate.city, candidate.role)
    state["office_address"] = ready.address
    # In "match" mode the reply must be in the caller's language, so the ready English answers stay off.
    gate = [ReadyAnswerGate(ready, state, transcript)] if s.get("llm.ready_answers", True) and reply_mode != "match" else []
    tts.check_line = lambda text: ("" if ANYTHING_ELSE_RE.match(text.strip()) and candidate_done(state.get("last_user", ""))
                                   else true_claim(text, state["saved"]()))
    recorder = []
    if s.get("call.record_calls", False):
        base = s.get("call.caller_audio_dir", "../private_audio")
        recorder = [make_recorder((s.root / base).resolve() / "calls" / f"{transcript.txt.stem}.mp3")]
    pipeline = Pipeline([transport.input(), stt, DropWhisperNoise(), aggregators.user(), *gate, brain, tts, transport.output(),
                         *recorder, aggregators.assistant()])
    latency, errors = UserBotLatencyObserver(), ErrorObserver()
    state["spoke"] = lambda: bool(tts.turn_raw)  # did this reply already say something?
    metrics = CallMetrics(transcript)  # real answer latency + false interruptions (agent/metrics.py)
    if s.get("call.record_caller_audio", False):  # test calls only: caller clips for the STT benchmark
        base = s.get("call.caller_audio_dir", "../private_audio")
        base = base if os.path.isabs(base) else os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), base)
        stt.record_dir = os.path.join(base, os.path.splitext(os.path.basename(str(transcript.txt)))[0])
    tts.metrics = metrics
    task = PipelineTask(pipeline, params=PipelineParams(enable_metrics=True, enable_usage_metrics=True),
                        observers=[latency, errors, metrics])

    async def say_and_end(text: str) -> None:
        if state["ended"]:
            return
        state["ended"] = True
        transcript.write("agent", text)
        await task.queue_frames([TTSSpeakFrame(text, append_to_context=False), EndFrame()])

    @latency.event_handler("on_latency_measured")
    async def on_latency(_obs, seconds: float):
        logger.info(f"Response latency: {seconds:.2f}s")
        transcript.write("metric", f"response latency {seconds:.2f}s", latency=seconds)

    if len(llms) > 1:
        from pipecat.frames.frames import LLMRunFrame, ManuallySwitchServiceFrame

        def block_secs(msg: str) -> float:
            """How long to leave a model alone: Groq's own "try again in 14m24s" / "2.3s", else a guess."""
            low = msg.lower()
            if "429" not in msg and "rate limit" not in low:
                return 30.0  # other error (e.g. a bad request): skip it for a while
            m = re.search(r"try again in (?:(\d+)m)?([\d.]+)s", msg)
            if m:
                return float(m.group(1) or 0) * 60 + float(m.group(2)) + 1
            return 900.0 if "per day" in low else 20.0

        def make_handler(i: int, label: str):
            async def on_llm_error(_svc, error):
                if i != state["llm_i"]:
                    return  # an older LLM, already replaced
                msg = str(getattr(error, "error", error))
                _LLM_DOWN[label] = time.time() + block_secs(msg)
                now = time.time()
                order = [(i + k) % len(llms) for k in range(1, len(llms))]
                nxt = next((j for j in order if _LLM_DOWN.get(chain[j][0], 0) <= now), None)
                if nxt is None:
                    return  # nothing left: the error observer speaks the error line
                state["llm_i"] = nxt
                logger.warning(f"LLM {label} failed ({msg[:160]}); switching to {chain[nxt][0]}")
                transcript.write("system", f"LLM {label} failed, switched to {chain[nxt][0]}")
                await task.queue_frames([ManuallySwitchServiceFrame(service=llms[nxt]), LLMRunFrame()])
            return on_llm_error

        for i, (label, svc) in enumerate(chain):
            svc.event_handler("on_error")(make_handler(i, label))

        @aggregators.user().event_handler("on_user_turn_started")
        async def back_to_best(_agg, _strategy):
            """Live 2026-12-30: after one used-up minute the whole rest of the call stayed on the weakest model."""
            now = time.time()
            best = next((j for j in range(len(chain)) if _LLM_DOWN.get(chain[j][0], 0) <= now), None)
            if best is not None and best < state["llm_i"]:
                state["llm_i"] = best
                transcript.write("system", f"LLM back to {chain[best][0]}")
                await task.queue_frames([ManuallySwitchServiceFrame(service=llms[best])])

    @errors.event_handler("on_error")
    async def on_error(_obs, event):
        text = str(event)
        if any(svc.name in text for svc in llms) and any(_LLM_DOWN.get(lbl, 0) <= time.time() for lbl, _ in chain):
            return  # an LLM failed but another one is free: its handler moves the call along
        if "completed with no audio" in text:
            return  # a reply we chose not to speak ([silent], on hold): not an error
        logger.error(f"Pipeline error: {event}")
        transcript.write("error", str(event)[:300])
        if "TTSService" in text:
            return  # one sentence lost to a voice hiccup: keep the call going, never hang up for it
        if not state.get("error_spoken"):
            state["error_spoken"] = True
            try:
                await booking.hr_callback(candidate, f"Technical problem during the AI call: {str(event)[:200]}")
            except Exception:  # noqa: BLE001
                pass
            await say_and_end(line("error", "ur" if state.get("urdu") else state["lang"]))

    @aggregators.user().event_handler("on_user_turn_stopped")
    async def on_user_turn(_agg, _strategy, message):
        text = getattr(message, "content", "") or ""
        metrics.user_text(text)
        state["idle_count"] = 0
        if reply_mode == "match":  # in English mode every fixed line stays English
            state["lang"] = langmod.detect(text, state["lang"])
            tts.last_lang = state["lang"]
        transcript.write("candidate", text)
        tts.new_turn()  # "never say the same line twice" only applies inside one reply
        if text.strip():
            state["last_user"] = text
            state.setdefault("since_bot", []).append(text)
            state.setdefault("user_lines", []).append(text)
        # Hold: after "ek minute / hold", only a line that comes back to us ("ji", "hello", "sorry", a job
        # question) is answered; side talk in between is not spoken, whatever the AI writes (works on every model).
        words = len(text.split())
        if state.get("hold") and time.monotonic() - state.get("hold_at", 0) > 120:
            state["hold"] = False  # never stay quiet for long: after 2 minutes answer normally again
        if state.get("hold"):
            if BACK_RE.search(text) or JOB_WORD_RE.search(text):
                state["hold"] = False
                tts.muted = False
            else:
                tts.muted = True
        elif text.strip() and words <= 8 and HOLD_RE.search(text) and not JOB_WORD_RE.search(text):
            state["hold"] = True
            state["hold_at"] = time.monotonic()
            transcript.write("system", "candidate put the call on hold")
        state["muted"] = tts.muted  # tools change nothing in the CRM while muted (agent/tools.py)
        side_talk = state.get("quiet") or tts.muted or (SIDE_CUE_RE.search(text) and not JOB_WORD_RE.search(text))
        to_us = not tts.muted and bool(BACK_RE.search(text) or TO_US_RE.search(text) or JOB_WORD_RE.search(text))
        state["must_answer"] = to_us
        tts.silent_fallback = f"{'جی، آواز آ رہی ہے۔' if state.get('urdu') else 'Yes, I can hear you.'} {last_question()}".strip() if to_us else None
        if to_us:
            side_talk = False
        if fillers and text.strip() and not side_talk:
            state["filler_task"] = asyncio.create_task(play_filler(time.monotonic()))

    async def play_filler(turn_ended: float):
        """A short "Okay." only when the answer is really late, and never on turn after turn."""
        state["turn_no"] = turn_no = state.get("turn_no", 0) + 1
        if turn_no - state.get("filler_turn", -99) < filler_gap:
            return  # one was said a moment ago: the user found "Alright / I see" before every answer annoying
        await asyncio.sleep(filler_delay)
        if tts.last_audio_at >= turn_ended or state.get("ended") or state.get("turn_no") != turn_no:
            return  # the answer already started, or the candidate has spoken again
        state["filler_turn"] = turn_no
        state["filler_i"] = (state.get("filler_i", -1) + 1) % len(fillers)
        # Only a ready-made filler, sent straight out; skipped if the answer text has already arrived.
        await tts.push_filler(fillers[state["filler_i"]], turn_ended)

    @aggregators.assistant().event_handler("on_assistant_turn_stopped")
    async def on_bot_turn(_agg, message):
        try:
            interrupted = bool(getattr(message, "interrupted", False))
            content = getattr(message, "content", "") or ""
            if not isinstance(content, str):
                content = str(content)
            # Pipecat sometimes ends the turn with an empty text (seen 2026-12-24): the AI's reply then never reached
            # the chat history and the AI forgot what it had said. Use what was given to the voice and add it ourselves.
            manual = False
            if not content.strip() and tts.turn_raw:
                content, manual = " ".join(t for t in tts.turn_raw if t).strip(), True
            tts.turn_raw = []
            if not content.strip():
                return  # a turn that only called a tool

            def remember(text: str) -> None:
                if manual:
                    context.add_message({"role": "assistant", "content": text})
            if tts.muted:  # on hold: whatever the AI wrote was not spoken; keep the history honest
                tts.muted = False
                state["muted"] = False
                remember("[silent]") if manual else mark_last_reply_silent()
                state["quiet"] = True
                transcript.write("system", f"on hold, not spoken: {content[:120]}")
                return
            if SILENT_RE.search(content) and not SILENT_RE.sub("", content).strip() and state.get("must_answer"):
                # The AI chose silence on a line meant for us: the voice said the fallback instead.
                spoken = f"{'جی، آواز آ رہی ہے۔' if state.get('urdu') else 'Yes, I can hear you.'} {last_question()}".strip()
                state["quiet"] = False
                state["must_answer"] = False
                remember(spoken) if manual else mark_last_reply_silent(spoken)
                transcript.write("agent", spoken)
                return
            if SILENT_RE.search(content) and not SILENT_RE.sub("", content).strip():
                # The candidate was talking to someone else (or it was noise): the AI chose to stay quiet.
                state["quiet"] = True
                remember("[silent]")
                transcript.write("system", "stayed silent (candidate talking to someone else, or noise)")
                return
            state["quiet"] = False
            state["must_answer"] = False
            content = SILENT_RE.sub("", content).strip()
            if content and state.get("logged") == (tts._turn_no, content):
                return  # Pipecat reports a line spoken by the system twice (live 22:27): keep one
            state["logged"] = (tts._turn_no, content)
            if content:
                state["last_bot"] = content
                state["since_bot"] = []
                stt.last_bot = content  # what was just asked helps Whisper hear the answer
                remember(content)
            transcript.write("agent", content, interrupted=interrupted)
            if interrupted:
                tidy_interrupted_reply()
            # Safety net: the AI sometimes says "HR will get back to you" without logging the callback (seen in
            # tests). A promise to the candidate must never be lost, so log it here when the AI forgot.
            if PROMISE_RE.search(content) and not state.get("callback_requested"):
                state["callback_requested"] = True
                state.setdefault("open_questions", []).append((state.get("last_user", ""), state.get("last_user", "")))
                reason = f"Auto-logged: the assistant told the candidate HR will follow up. Candidate said: {state.get('last_user', '')}"[:400]
                transcript.write("system", "HR callback logged automatically (the AI promised it without logging)")
                asyncio.create_task(log_callback(reason))
        except Exception as e:  # noqa: BLE001 - bookkeeping must never break the call
            logger.warning(f"on_bot_turn: {e!r}")

    async def log_callback(reason: str):
        try:
            await booking.hr_callback(candidate, reason)
        except Exception as e:  # noqa: BLE001
            logger.warning(f"auto HR callback failed: {e!r}")

    def last_question() -> str:
        """The last thing we asked (its last sentence), to repeat when the AI wrongly chose silence."""
        last = state.get("last_bot") or greeting
        parts = [p.strip() for p in re.split(r"(?<=[.?!۔؟])\s+", last) if p.strip()]
        asks = [p for p in parts if p.endswith(("?", "؟"))]
        return (asks or parts or [""])[-1]

    def mark_last_reply_silent(replacement: str = "[silent]"):
        msgs = context.get_messages()
        for i in range(len(msgs) - 1, -1, -1):
            m = msgs[i]
            if not isinstance(m, dict):
                return
            if m.get("role") == "assistant" and isinstance(m.get("content"), str):
                m["content"] = replacement
                context.set_messages(msgs)
                return

    def tidy_interrupted_reply():
        """An interrupted reply is stored as far as it was spoken ("... Monday to"). The AI then copies that
        and starts writing half sentences itself (seen 2026-12-24). Keep only its complete sentences."""
        msgs = context.get_messages()
        for i in range(len(msgs) - 1, -1, -1):
            m = msgs[i]
            if not isinstance(m, dict):
                return  # Gemini's own message type: leave the history alone
            if m.get("role") != "assistant" or not isinstance(m.get("content"), str):
                continue
            text = m["content"].strip()
            cut = max(text.rfind(c) for c in ".?!")
            kept = text[:cut + 1].strip() if cut >= 0 else ""
            if kept != text:
                if kept:
                    m["content"] = kept
                else:
                    msgs.pop(i)
                context.set_messages(msgs)
            break

    @aggregators.user().event_handler("on_user_turn_idle")
    async def on_idle(_agg):
        state["idle_count"] += 1
        if state["idle_count"] == 1:
            await task.queue_frames([TTSSpeakFrame(line("idle", "ur" if state.get("urdu") else state["lang"]), append_to_context=False)])
        else:
            await say_and_end(line("goodbye", "ur" if state.get("urdu") else state["lang"]))

    @transport.event_handler("on_client_connected")
    async def on_connected(_transport, _client):
        transcript.write("agent", greeting)
        try:
            await asyncio.wait_for(asyncio.shield(greet_audio), 6.0)
        except Exception:  # noqa: BLE001 - not ready: it is spoken normally below
            pass
        await task.queue_frames([TTSSpeakFrame(greeting, append_to_context=False)])

    @transport.event_handler("on_client_disconnected")
    async def on_disconnected(_transport, _client):
        transcript.write("system", "Candidate hung up")
        await task.cancel()

    async def call_limit():
        await asyncio.sleep(max(30.0, float(s.get("call.max_minutes", 9)) * 60 - 30))
        await say_and_end(line("time_up", "ur" if state.get("urdu") else state["lang"]))

    fillers = list(s.get("call.fillers", []) or [])
    filler_delay = float(s.get("call.filler_delay_secs", 1.5))
    filler_gap = int(s.get("call.filler_every_turns", 4))

    # Pre-make the fixed lines in the background; the shared cache keeps them for later calls too.
    warmer = asyncio.create_task(tts.warm(fillers + [line("goodbye", greet_lang), line("idle", greet_lang),
                                                     line("error", greet_lang), line("time_up", greet_lang),
                                                     line("repeat", greet_lang)]))
    limiter = asyncio.create_task(call_limit())
    stalls = asyncio.create_task(watch_stalls(lambda secs: transcript.write("system", f"program stalled {secs}s", stall_s=secs)))
    try:
        await PipelineRunner(handle_sigint=handle_sigint).run(task)
    finally:
        limiter.cancel()
        edge_ready.cancel()
        stalls.cancel()
        warmer.cancel()
        greet_audio.cancel()
        summary = metrics.summary()
        transcript.write("system", "Call summary: " + ", ".join(f"{k} {v}" for k, v in summary.items()), summary=summary)
        transcript.write("system", f"short sounds the agent talked over: {real_speech.ignored}")
        if state.get("open_questions"):
            try:
                n = open_questions.add(s.root / "open_questions.md", state["open_questions"])
                transcript.write("system", f"new questions for HR in open_questions.md: {n}")
            except OSError as e:
                logger.warning(f"open questions not saved: {e!r}")
        transcript.write("system", "Call ended" + (f"; booked {state['booked']}" if state.get("booked") else ""))
        await booking.close()
        logger.info(f"Transcript saved: {transcript.txt}")
