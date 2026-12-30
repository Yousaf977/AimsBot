"""Turns a raw HR recording into voices/hr/reference.wav for voice cloning.

Steps: 24 kHz mono -> remove hum below 90 Hz -> reduce steady noise -> even out volume ->
cut the chosen stretch -> trim silence at both ends -> check length, noise and clipping.

Run:
  .venv\\Scripts\\python voice_tools\\prepare_reference.py voices\\hr\\original.m4a --start 34.9 --end 57.4
Then check voices\\hr\\reference.txt: it must hold the exact words spoken in the clip.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

import numpy as np

FILTERS = "highpass=f=90,afftdn=nf=-45:tn=1,loudnorm=I=-20:TP=-2:LRA=11"
TRIM = ("silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.1,"
        "areverse,silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.15,areverse")


def run(cmd: list[str]) -> bytes:
    return subprocess.run(cmd, check=True, capture_output=True).stdout


def levels(wav: Path) -> dict:
    x = np.frombuffer(run(["ffmpeg", "-v", "error", "-i", str(wav), "-f", "s16le", "-ac", "1", "-ar", "24000", "-"]),
                      dtype=np.int16).astype(np.float32) / 32768
    frame = 480
    n = len(x) // frame
    db = 20 * np.log10(np.sqrt((x[: n * frame].reshape(n, frame) ** 2).mean(axis=1)) + 1e-9)
    speech, quiet = np.percentile(db, 85), np.percentile(db, 5)
    return {"seconds": round(len(x) / 24000, 1), "speech_dbfs": round(float(speech), 1),
            "quiet_dbfs": round(float(quiet), 1), "snr_db": round(float(speech - quiet), 1),
            "clipped": int((np.abs(x) > 0.99).sum())}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("source")
    ap.add_argument("--start", type=float, default=0.0)
    ap.add_argument("--end", type=float)
    ap.add_argument("--out", default="voices/hr/reference.wav")
    a = ap.parse_args()
    out = Path(a.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    cut = ["-ss", str(a.start)] + (["-to", str(a.end)] if a.end else [])
    run(["ffmpeg", "-v", "error", "-y", "-i", a.source, "-af", FILTERS, "-ac", "1", "-ar", "24000",
         str(out.with_suffix(".full.wav"))])
    run(["ffmpeg", "-v", "error", "-y", *cut, "-i", str(out.with_suffix(".full.wav")), "-af", TRIM,
         "-ac", "1", "-ar", "24000", "-sample_fmt", "s16", str(out)])
    out.with_suffix(".full.wav").unlink()
    report = levels(out)
    warnings = []
    if report["seconds"] < 10:
        warnings.append("Under 10 seconds: the clone will not sound like her. Aim for 20-30 s.")
    elif report["seconds"] > 35:
        warnings.append("Over 35 seconds: most cloning models use only the first 10-30 s. Pick a shorter stretch.")
    if report["snr_db"] < 25:
        warnings.append(f"Background noise: speech is only {report['snr_db']} dB above the quiet parts (want 30+). "
                        "Re-record in a quiet room, phone 15-20 cm from the mouth, fan and AC off.")
    if report["clipped"] > 20:
        warnings.append("Clipping: the recording was too loud. Record again further from the mic.")
    print(json.dumps(report, indent=1))
    print("WARNINGS:\n- " + "\n- ".join(warnings) if warnings else "No problems found.")
    print("More than one speaker cannot be measured here: listen once and make sure only she speaks.")
    if not out.with_suffix(".txt").exists():
        print(f"Now write the exact words of the clip into {out.with_suffix('.txt')}", file=sys.stderr)


if __name__ == "__main__":
    main()
