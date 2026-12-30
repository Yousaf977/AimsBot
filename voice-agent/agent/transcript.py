"""Writes every call's transcript to logs/transcripts/<time>_<name>.txt (and .jsonl for tools)."""

from __future__ import annotations

import json
import re
from datetime import datetime
from pathlib import Path

from .background import write_later
from .booking import PK_TZ


class Transcript:
    def __init__(self, folder: Path, candidate_name: str, channel: str):
        folder.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now(PK_TZ).strftime("%Y-%m-%d_%H-%M-%S")
        safe = re.sub(r"[^A-Za-z0-9]+", "-", candidate_name).strip("-") or "candidate"
        self.txt = folder / f"{stamp}_{safe}.txt"
        self.jsonl = self.txt.with_suffix(".jsonl")
        self.write("system", f"Call started ({channel}) with {candidate_name}")

    def write(self, who: str, text: str, **extra) -> None:
        now = datetime.now(PK_TZ)
        text = (text or "").strip()
        if not text:
            return
        write_later(self._append, self.txt, f"[{now:%H:%M:%S}] {who.upper():9s} {text}\n")
        write_later(self._append, self.jsonl,
                    json.dumps({"t": now.isoformat(), "who": who, "text": text, **extra}, ensure_ascii=False) + "\n")

    @staticmethod
    def _append(path: Path, line: str) -> None:
        with open(path, "a", encoding="utf-8") as f:
            f.write(line)
