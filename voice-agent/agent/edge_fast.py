"""Microsoft Edge voices over connections that are already open.

edge-tts opens a new connection for every sentence; on this network that alone took ~1.0-1.1 s of the ~1.5 s before
the first sound (measured 2026-12-29). Here a couple of connections are opened ahead during a call, one is used per
sentence, and a new one is opened behind it. Any problem: the caller falls back to plain edge-tts."""
from __future__ import annotations

import asyncio
import time
from typing import AsyncGenerator
from xml.sax.saxutils import escape

import aiohttp
from edge_tts.communicate import connect_id, date_to_string, mkssml, ssml_headers_plus_data
from edge_tts.config import TTSConfig
from edge_tts.constants import SEC_MS_GEC_VERSION, WSS_HEADERS, WSS_URL
from edge_tts.drm import DRM
from edge_tts.network import SSL_CTX
from edge_tts.text import remove_incompatible_characters
from loguru import logger

MAX_AGE = 25.0   # seconds an unused connection is trusted
READY = 2        # connections kept open during a call


class EdgePool:
    def __init__(self) -> None:
        self._session: aiohttp.ClientSession | None = None
        self._ready: list[tuple[float, aiohttp.ClientWebSocketResponse]] = []
        self._opening: set[asyncio.Task] = set()
        self.active_until = 0.0

    async def _open(self) -> aiohttp.ClientWebSocketResponse:
        if self._session is None or self._session.closed:
            self._session = aiohttp.ClientSession(trust_env=True)
        ws = await asyncio.wait_for(self._session.ws_connect(
            f"{WSS_URL}&ConnectionId={connect_id()}&Sec-MS-GEC={DRM.generate_sec_ms_gec()}&Sec-MS-GEC-Version={SEC_MS_GEC_VERSION}",
            compress=15, headers=DRM.headers_with_muid(WSS_HEADERS), ssl=SSL_CTX), 4.0)
        await ws.send_str(
            f"X-Timestamp:{date_to_string()}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n"
            '{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},'
            '"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}\r\n')
        return ws

    async def _add(self) -> None:
        try:
            ws = await self._open()
            self._ready.append((time.monotonic(), ws))
        except Exception as e:  # noqa: BLE001
            logger.debug(f"edge connection not opened ahead: {e!r}")

    def refill(self) -> None:
        while len(self._ready) + len(self._opening) < READY and time.monotonic() < self.active_until:
            t = asyncio.create_task(self._add())
            self._opening.add(t)
            t.add_done_callback(self._opening.discard)

    async def _drop_old(self) -> None:
        now = time.monotonic()
        old = [w for t, w in self._ready if now - t > MAX_AGE or w.closed]
        self._ready = [(t, w) for t, w in self._ready if w not in old]
        for w in old:
            await w.close()

    async def keepalive(self, every: float = 5.0) -> None:
        """Runs for the length of a call: always a fresh connection waiting."""
        try:
            while True:
                self.active_until = time.monotonic() + 3 * every
                await self._drop_old()
                self.refill()
                await asyncio.sleep(every)
        finally:
            self.active_until = 0.0

    async def stream(self, text: str, voice: str, rate: str) -> AsyncGenerator[bytes, None]:
        """mp3 bytes as they arrive. Raises before the first byte if the service does not answer."""
        ssml = mkssml(TTSConfig(voice, rate, "+0%", "+0Hz", "SentenceBoundary"), escape(remove_incompatible_characters(text)))
        await self._drop_old()
        for attempt in range(2):  # a waiting connection may have been closed by the server: then a new one, once
            waiting = bool(self._ready)
            ws = self._ready.pop(0)[1] if waiting else await self._open()
            self.refill()
            got = False
            try:
                await ws.send_str(ssml_headers_plus_data(connect_id(), date_to_string(), ssml))
                async for msg in ws:
                    if msg.type == aiohttp.WSMsgType.TEXT:
                        if "Path:turn.end" in msg.data:
                            break
                    elif msg.type == aiohttp.WSMsgType.BINARY and len(msg.data) >= 2:
                        n = int.from_bytes(msg.data[:2], "big")
                        if b"Path:audio" in msg.data[2:2 + n] and len(msg.data) > 2 + n:
                            got = True
                            yield msg.data[2 + n:]
                    elif msg.type == aiohttp.WSMsgType.ERROR:
                        raise RuntimeError("edge connection error")
                if got:
                    return
            except Exception:
                if got or not waiting:
                    raise
            finally:
                closing = asyncio.create_task(ws.close())
                self._opening_close = closing
        raise RuntimeError(f"no audio from {voice}")


POOL = EdgePool()
