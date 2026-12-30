"""When does the caller really take over?

Live 2026-12-30 (WhatsApp): every small sound ("اوہ", a click, the phone's own echo) stopped the agent in the middle of a
sentence, which the caller heard as "the voice disappears for some seconds". While the agent speaks, only real speech
stops it: HOLD_SECS of it, or a short line with meaning ("ایک منٹ", "نہیں"). A short "haan" over the agent's last words is
kept, and counts as the answer once the agent has finished.
"""
from __future__ import annotations

import asyncio
import re
import time

from loguru import logger
from pipecat.frames.frames import (BotStartedSpeakingFrame, BotStoppedSpeakingFrame, TranscriptionFrame,
                                   VADUserStartedSpeakingFrame, VADUserStoppedSpeakingFrame)
from pipecat.turns.user_start.base_user_turn_start_strategy import BaseUserTurnStartStrategy
from pipecat.turns.user_stop import SpeechTimeoutUserTurnStopStrategy

HOLD_SECS = 0.8   # speech this long (plus the 0.2 s it takes to notice it) stops the agent
KEEP_SECS = 1.5   # a short word this close before the agent's last word is an answer
STOP_WORD_RE = re.compile(r"(?<!\w)(no|nahi\w*|nahin|stop|wait|hold|sorry|hello|نہیں|نہی|نو|رکو|رکیں|سنو|سنیں|ہیلو|ہلو|سوری|بس|ایک منٹ)(?!\w)", re.I)


def takes_over(text: str) -> bool:
    """A short line said while the agent speaks: is it more than "hmm / ji / achha / oh"?"""
    return len((text or "").split()) >= 3 or bool(STOP_WORD_RE.search(text or ""))


class TurnStop(SpeechTimeoutUserTurnStopStrategy):
    async def late_text(self, text: str) -> None:
        """The words came before the turn was opened: end the turn after the usual short wait."""
        self._text = text
        self._stt_wait_done = True
        await self._restart_user_speech_timer()


class RealSpeechStart(BaseUserTurnStartStrategy):
    def __init__(self, stop: TurnStop, **kwargs):
        super().__init__(**kwargs)
        self._stop, self._bot, self._open = stop, False, False
        self._timer: asyncio.Task | None = None
        self._kept: tuple[float, str] | None = None
        self.ignored = 0

    @property
    def requires_vad(self) -> bool:
        return True

    async def cleanup(self):
        self._cancel()
        await super().cleanup()

    async def handle_user_turn_started(self):
        self._open, self._kept = True, None
        self._cancel()

    async def handle_user_turn_stopped(self):
        self._open = False

    def _cancel(self) -> None:
        if self._timer and self._timer is not asyncio.current_task():
            self._timer.cancel()
        self._timer = None

    async def _after_hold(self) -> None:
        await asyncio.sleep(HOLD_SECS)
        self._timer = None
        if not self._open:
            await self.report_user_turn_started()

    async def process_frame(self, frame):
        if isinstance(frame, BotStartedSpeakingFrame):
            self._bot = True
        elif isinstance(frame, BotStoppedSpeakingFrame):
            self._bot = False
            kept, self._kept = self._kept, None
            if self._timer and not self._open:      # still talking as the agent finishes: it is their turn
                await self.report_user_turn_started()
            elif kept and not self._open:
                if time.monotonic() - kept[0] <= KEEP_SECS:
                    await self.report_user_turn_started()
                    await self._stop.late_text(kept[1])
                else:
                    await self.trigger_reset_aggregation()
        elif isinstance(frame, VADUserStartedSpeakingFrame) and not self._open:
            if not self._bot:
                await self.report_user_turn_started()
            else:
                self._cancel()
                self._timer = asyncio.create_task(self._after_hold())
        elif isinstance(frame, VADUserStoppedSpeakingFrame):
            self._cancel()
        elif isinstance(frame, TranscriptionFrame) and not self._open and frame.text.strip():
            if not self._bot or takes_over(frame.text):
                await self.report_user_turn_started()
            else:
                self.ignored += 1
                logger.info(f"agent kept talking over: {frame.text.strip()!r}")
                self._kept = (time.monotonic(), frame.text)
