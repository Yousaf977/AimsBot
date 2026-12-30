"""Slow disk writes off the audio path. The project lives on a network drive that can stall for seconds; anything
written directly from the call's event loop then freezes the voice (suspected in the live call of 2026-12-28 21:55)."""

from __future__ import annotations

import asyncio
import atexit
import queue
import threading
import time
from concurrent.futures import ThreadPoolExecutor

from loguru import logger

_writer = ThreadPoolExecutor(max_workers=1, thread_name_prefix="disk")  # one thread: lines stay in order


def write_later(fn, *args) -> None:
    def job():
        for attempt in range(3):
            try:
                return fn(*args)
            except OSError as e:
                if attempt == 2:
                    logger.warning(f"disk write failed: {e!r}")
                else:
                    time.sleep(1 + attempt)
            except Exception as e:  # noqa: BLE001
                logger.warning(f"disk write failed: {e!r}")
                return None
    _writer.submit(job)


class BackgroundStream:
    """Stands in for sys.stderr: text is queued and written by a thread."""

    def __init__(self, stream):
        self._stream, self._q = stream, queue.Queue()
        self._thread = threading.Thread(target=self._run, daemon=True, name="log")
        self._thread.start()
        atexit.register(self.close)

    def _run(self):
        while (text := self._q.get()) is not None:
            try:
                self._stream.write(text)
                if self._q.empty():
                    self._stream.flush()
            except Exception:  # noqa: BLE001 - a lost log line must not stop the call
                pass

    def write(self, text):
        self._q.put(text)
        return len(text)

    def flush(self):
        pass

    def close(self):
        self._q.put(None)
        self._thread.join(timeout=5)

    def __getattr__(self, name):
        return getattr(self._stream, name)


async def watch_stalls(on_stall, limit: float = 0.5) -> None:
    """Calls on_stall(seconds) when the event loop was frozen for longer than `limit`."""
    while True:
        t = time.monotonic()
        await asyncio.sleep(0.25)
        late = time.monotonic() - t - 0.25
        if late > limit:
            on_stall(round(late, 2))
