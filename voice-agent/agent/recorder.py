"""Whole-call recording: caller on the left, agent on the right, one small mp3 per call (private folder, never in git)."""
from __future__ import annotations

import subprocess
import threading
from pathlib import Path

from loguru import logger
from pipecat.processors.audio.audio_buffer_processor import AudioBufferProcessor


def make_recorder(target: Path) -> AudioBufferProcessor:
    rec = AudioBufferProcessor(num_channels=2, auto_start_recording=True)

    def save(audio: bytes, rate: int, channels: int) -> None:
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "s16le", "-ar", str(rate), "-ac", str(channels), "-i", "-",
                            "-b:a", "64k", str(target)], input=audio, check=True, timeout=120,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            logger.info(f"Call recording saved: {target}")
        except Exception as e:  # noqa: BLE001 - a recording must never break a call
            logger.warning(f"call recording failed: {e!r}")

    @rec.event_handler("on_audio_data")
    async def on_audio(_rec, audio, rate, channels):
        if audio:
            threading.Thread(target=save, args=(bytes(audio), rate, channels), daemon=False).start()

    return rec
