"""Cloned HR voice: client for the Colab server (colab/clone_server.py).

Reads CLONE_TTS_URL and CLONE_TTS_KEY from .env. Streams 16-bit PCM so playback starts on the
first chunk. If the server is down or slow, VoiceTTSService falls back to the free voice.
"""

from __future__ import annotations

import asyncio
import os
from collections.abc import AsyncGenerator

import httpx

from loguru import logger

from .speakable import speakable
from .tts import Audio, SpeechEngine

_ENGINES: dict = {}  # (event loop, url) -> engine, so every call reuses one warm connection


class ClonedEngine(SpeechEngine):
    name = "cloned"

    def __init__(self, url: str, key: str, language: str = "English", timeout: float = 20.0,
                 words: dict | None = None, opts: dict | None = None):
        self.url = url.rstrip("/")
        self.opts = opts or {}  # extra settings for the voice server, e.g. GPT-SoVITS temperature/top_k
        self.words = words or {}
        self.key = key
        self.language = language
        self.sample_rate = 24000
        self._client = httpx.AsyncClient(timeout=httpx.Timeout(timeout, connect=5.0))

    @classmethod
    def from_settings(cls, s) -> "ClonedEngine":
        url = os.getenv("CLONE_TTS_URL", "").strip()
        if not url:
            raise RuntimeError("CLONE_TTS_URL is not set in .env (start the Colab notebook first)")
        try:
            loop_id = id(asyncio.get_running_loop())
        except RuntimeError:
            loop_id = None
        k = (loop_id, url)
        if k not in _ENGINES:
            _ENGINES[k] = cls(url, os.getenv("CLONE_TTS_KEY", "").strip(), s.get("tts.cloned.language", "English"),
                              words=s.get("tts.cloned.pronounce", {}) or {}, opts=s.get("tts.cloned.opts", {}) or {})
        return _ENGINES[k]

    def _headers(self) -> dict:
        return {"X-Clone-Key": self.key, "bypass-tunnel-reminder": "1"}

    async def keepalive(self, every: float = 20.0) -> None:
        """Ping the server so the tunnel connection stays open between turns and calls."""
        while True:
            try:
                await self._client.get(f"{self.url}/health", headers=self._headers(), timeout=10.0)
            except Exception as e:  # noqa: BLE001
                logger.debug(f"clone keep-alive failed: {e!r}")
            await asyncio.sleep(every)

    async def stream(self, text: str, lang: str) -> AsyncGenerator[bytes, None]:
        # The cloned model speaks English only; non-English lines go to the free voice via fallback.
        if lang != "en":
            raise RuntimeError(f"cloned voice is English-only (got {lang})")
        spoken = speakable(text, self.words)  # "6:30 PM" -> "six thirty P M", CNIC -> "C N I C", ...
        async with self._client.stream("POST", f"{self.url}/tts", json={"text": spoken, "language": self.language, "opts": self.opts},
                                       headers=self._headers()) as r:
            if r.status_code != 200:
                raise RuntimeError(f"clone server HTTP {r.status_code}")
            self.sample_rate = int(r.headers.get("X-Sample-Rate", self.sample_rate))
            leftover = b""
            async for chunk in r.aiter_bytes():
                data = leftover + chunk
                cut = len(data) - (len(data) % 2)  # keep whole 16-bit samples
                leftover = data[cut:]
                if cut:
                    yield data[:cut]

    async def synthesize(self, text: str, lang: str) -> Audio:
        pcm = bytearray()
        async for c in self.stream(text, lang):
            pcm += c
        if not pcm:
            raise RuntimeError("clone server returned no audio")
        return Audio(bytes(pcm), self.sample_rate)
