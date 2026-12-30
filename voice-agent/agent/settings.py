"""Loads config.yaml and .env into one Settings object."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import yaml
from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parent.parent


@dataclass
class Settings:
    raw: dict[str, Any]
    root: Path

    def get(self, dotted: str, default: Any = None) -> Any:
        node: Any = self.raw
        for part in dotted.split("."):
            if not isinstance(node, dict) or part not in node:
                return default
            node = node[part]
        return node

    def path(self, dotted: str, default: str = "") -> Path:
        return (self.root / str(self.get(dotted, default))).resolve()

    @staticmethod
    def env(name: str, required: bool = True) -> str:
        value = os.getenv(name, "").strip()
        if required and not value:
            raise RuntimeError(f"{name} is missing. Put it in .env (see .env.example).")
        return value

    def faq_text(self) -> str:
        """The FAQ as sent to the AI: notes for HR (<!-- -->) and the "must NOT answer" list (already in the
        rules) are left out, because every word here is paid in tokens on every turn of the call."""
        import re
        text = self.path("company.faq_file", "company_faq.md").read_text(encoding="utf-8")
        text = re.sub(r"<!--.*?-->", "", text, flags=re.S)
        text = re.split(r"\n## Things the assistant must NOT answer", text)[0]
        from agent.open_questions import answered
        return re.sub(r"\n{3,}", "\n\n", text).strip() + answered(self.root / "open_questions.md")


def load_settings(config_path: str | os.PathLike | None = None) -> Settings:
    load_dotenv(ROOT / ".env")
    path = Path(config_path) if config_path else ROOT / os.getenv("AGENT_CONFIG", "config.yaml")
    with open(path, encoding="utf-8") as f:
        raw = yaml.safe_load(f) or {}
    return Settings(raw=raw, root=ROOT)
