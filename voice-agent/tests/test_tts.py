"""Generates 10 sample sentences (Urdu, Hindi, English) with every voice engine and
prints the time per sentence. WAV files go to logs/tts_samples/<engine>/ so you can listen.

Engines tested:
  edge     free voice (Microsoft neural voices, no key)
  gemini   backup voice (Gemini TTS, free tier)
  cloned   the HR person's cloned voice (Phase 2; skipped until it is set up)

Run:  C:\\Users\\Operations\\aimsbot-voice-envs\\agent\\Scripts\\python tests\\test_tts.py [edge gemini cloned]
"""

from __future__ import annotations

import asyncio
import os
import sys
import time
import wave
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from agent.settings import load_settings  # noqa: E402
from agent.tts import EdgeEngine, GeminiEngine  # noqa: E402

SENTENCES = [
    ("ur", "السلام علیکم، میں AIMS Technologies کی HR اسسٹنٹ بات کر رہی ہوں۔"),
    ("ur", "آپ کا انٹرویو پیر کے دن شام چھ بجے بک ہو گیا ہے۔"),
    ("ur", "بیسک سیلری چالیس ہزار روپے ہے، اس کے علاوہ کمیشن بھی ملتا ہے۔"),
    ("ur", "یہ سوال میں HR ٹیم تک پہنچا دیتی ہوں، وہ آپ کو جلد کال کریں گے۔"),
    ("hi", "नमस्ते, मैं AIMS Technologies की HR असिस्टेंट बोल रही हूँ।"),
    ("hi", "ऑफिस का समय शाम तीन बजे से रात ग्यारह बजे तक है।"),
    ("hi", "क्या आप कल शाम इंटरव्यू के लिए आ सकते हैं?"),
    ("en", "Hello, I'm the AI assistant from AIMS Technologies HR."),
    ("en", "Your interview is booked for Monday at six PM. Please bring your CNIC."),
    ("en", "Thank you for your time. Have a good day!"),
]


def save(path: Path, pcm: bytes, rate: int) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm)


async def run_engine(name: str, engine) -> list[float | None]:
    print(f"\n=== {name} ===")
    times: list[float | None] = []
    for i, (lang, text) in enumerate(SENTENCES, 1):
        started = time.perf_counter()
        try:
            audio = await engine.synthesize(text, lang)
            took = time.perf_counter() - started
            secs = len(audio.pcm) / 2 / audio.sample_rate
            save(ROOT / "logs" / "tts_samples" / name / f"{i:02d}_{lang}.wav", audio.pcm, audio.sample_rate)
            print(f"{i:2d}. [{lang}] {took:5.2f}s to make {secs:4.1f}s of speech | {text}")
            times.append(took)
        except Exception as e:  # noqa: BLE001
            took = time.perf_counter() - started
            print(f"{i:2d}. [{lang}] FAILED after {took:.2f}s: {e!r} | {text}")
            times.append(None)
    return times


async def main() -> None:
    s = load_settings()
    wanted = sys.argv[1:] or ["edge", "gemini", "cloned"]
    engines = {}
    if "edge" in wanted:
        engines["edge"] = EdgeEngine(s.get("tts.free_voice.voices"), s.get("tts.free_voice.rate", "+0%"))
    if "gemini" in wanted and os.getenv("GEMINI_API_KEY"):
        engines["gemini"] = GeminiEngine(os.getenv("GEMINI_API_KEY"), s.get("tts.gemini_model"))
    if "cloned" in wanted:
        try:
            from agent.tts_cloned import ClonedEngine

            engines["cloned"] = ClonedEngine.from_settings(s)
        except Exception as e:  # noqa: BLE001
            print(f"(cloned voice skipped: {e})")

    summary = {}
    for name, engine in engines.items():
        summary[name] = await run_engine(name, engine)

    print("\n=== Summary ===")
    for name, times in summary.items():
        ok = [t for t in times if t is not None]
        failed = len(times) - len(ok)
        if ok:
            ok.sort()
            print(f"{name:7s} median {ok[len(ok) // 2]:.2f}s, slowest {ok[-1]:.2f}s, failed {failed}/{len(times)}")
        else:
            print(f"{name:7s} all {failed} failed")


if __name__ == "__main__":
    asyncio.run(main())
