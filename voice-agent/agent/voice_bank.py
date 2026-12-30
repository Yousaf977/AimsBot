"""Ready-made HR-voice lines, each one checked before use (scripts/build_voice_bank.py).

The cloned voice sometimes garbles short sentences ("Which day can you come?" came out as "ammm", live 2026-12-28).
Lines the agent says often are made in advance, listened to by Whisper, and only kept when every word is right."""

from __future__ import annotations

import json
import re
import wave
from pathlib import Path

from loguru import logger

DIR = Path(__file__).resolve().parent.parent / "voices" / "bank"
_LINES: dict[str, tuple[bytes, int]] = {}
_loaded = False


def key(text: str) -> str:
    return re.sub(r"\s+", " ", text).strip().lower()


def load() -> int:  # called at import, see below
    """Reads the bank into memory once, at bot start (S: is slow)."""
    global _loaded
    _loaded = True
    index = DIR / "index.json"
    try:
        for text, name in json.loads(index.read_text(encoding="utf-8")).items():
            with wave.open(str(DIR / name), "rb") as w:
                _LINES[key(text)] = (w.readframes(w.getnframes()), w.getframerate())
    except FileNotFoundError:
        pass
    except Exception as e:  # noqa: BLE001 - without the bank the lines are simply made live
        logger.warning(f"voice bank not loaded: {e!r}")
    logger.info(f"voice bank: {len(_LINES)} checked lines")
    return len(_LINES)


def get(text: str) -> tuple[bytes, int] | None:
    if not _loaded:
        load()
    return _LINES.get(key(text))


load()  # at bot start, so no call waits for the slow S: drive
