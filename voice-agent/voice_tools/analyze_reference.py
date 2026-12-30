"""Checks a voice-cloning reference recording: length, loudness, noise, clipping, and transcribes it.

Run: .venv\\Scripts\\python voice_tools\\analyze_reference.py voices\\hr\\original.m4a
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import httpx
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from agent.settings import load_settings  # noqa: E402
from agent.tts import decode_to_pcm  # noqa: E402


def analyze(path: Path) -> dict:
    audio = decode_to_pcm(path.read_bytes(), 24000)
    x = np.frombuffer(audio.pcm, dtype=np.int16).astype(np.float32) / 32768
    frame = 480  # 20 ms
    n = len(x) // frame
    rms = np.sqrt((x[: n * frame].reshape(n, frame) ** 2).mean(axis=1) + 1e-12)
    db = 20 * np.log10(rms)
    noise_db = float(np.percentile(db, 10))
    speech_db = float(np.percentile(db, 90))
    speech = db > noise_db + 12
    return {
        "seconds": round(len(x) / 24000, 1),
        "speech_seconds": round(float(speech.sum()) * 0.02, 1),
        "peak_dbfs": round(float(20 * np.log10(np.abs(x).max() + 1e-9)), 1),
        "clipped_samples": int((np.abs(x) > 0.99).sum()),
        "noise_floor_dbfs": round(noise_db, 1),
        "speech_level_dbfs": round(speech_db, 1),
        "snr_db": round(speech_db - noise_db, 1),
    }


def transcribe(path: Path) -> dict:
    key = load_settings().env("GROQ_API_KEY")
    with open(path, "rb") as f:
        r = httpx.post("https://api.groq.com/openai/v1/audio/transcriptions",
                       headers={"Authorization": f"Bearer {key}"},
                       files={"file": (path.name, f)},
                       data={"model": "whisper-large-v3", "response_format": "verbose_json"}, timeout=120)
    r.raise_for_status()
    return r.json()


if __name__ == "__main__":
    p = Path(sys.argv[1])
    report = analyze(p)
    print(json.dumps(report, indent=1))
    warn = []
    if report["speech_seconds"] < 10: warn.append("Less than 10 s of speech: cloning will sound unlike her.")
    if report["snr_db"] < 25: warn.append(f"Noisy: speech is only {report['snr_db']} dB above the background (want 30+).")
    if report["clipped_samples"] > 50: warn.append("Clipping: she was too close to the mic or too loud.")
    if report["speech_level_dbfs"] < -35: warn.append("Very quiet recording.")
    print("WARNINGS:", warn or "none")
    t = transcribe(p)
    print("LANGUAGE:", t.get("language"))
    for s in t.get("segments", []):
        print(f"  {s['start']:6.1f}-{s['end']:6.1f}s  {s['text'].strip()}")
    (p.parent / "whisper_transcript.json").write_text(json.dumps(t, ensure_ascii=False, indent=1), encoding="utf-8")
