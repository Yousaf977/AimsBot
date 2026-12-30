"""Per-call numbers: how fast the real answer starts, and how often the caller cut the bot off for nothing.

Pipecat's own latency number stops at the first sound the bot makes, which is usually the filler ("Okay."),
so it looks better than the call feels. This observer measures, for every caller turn:
  - filler_s: caller stopped speaking -> first audio of the filler
  - answer_s: caller stopped speaking -> first audio of the real answer (not the filler)
and counts barge-ins (caller spoke while the bot was speaking), split into real ones and false ones
(the words were only a backchannel like "ji / hmm / achha", or nothing usable).
"""

from __future__ import annotations

import re
import statistics
import time

from pipecat.frames.frames import (
    BotStartedSpeakingFrame,
    BotStoppedSpeakingFrame,
    VADUserStartedSpeakingFrame,
    VADUserStoppedSpeakingFrame,
)
from pipecat.observers.base_observer import BaseObserver, FramePushed

# Short sounds that mean "I'm listening", not "stop talking".
BACKCHANNEL_RE = re.compile(
    r"^\W*(hmm+|hm+|mm+|ji|jee|haan|han|ha|achha|acha|accha|ok|okay|theek|thik|right|yes|yeah|uh|um|"
    r"ہوں|ہمم|جی|ہاں|ہا|اچھا|ٹھیک|اوکے)(\W+(hmm+|ji|jee|haan|han|achha|acha|ok|okay|hai|ہے|جی|ہاں|اچھا|ٹھیک))*\W*$",
    re.I)


def is_false_barge_in(text: str) -> bool:
    """True when what the caller said while the bot spoke was empty, one or two noise words, or a backchannel."""
    text = (text or "").strip()
    if not text:
        return True
    return bool(BACKCHANNEL_RE.match(text))


def _pct(values: list[float], q: float) -> float | None:
    if not values:
        return None
    v = sorted(values)
    return round(v[min(len(v) - 1, int(len(v) * q))], 2)


class CallMetrics(BaseObserver):
    """Watches the frames of one call. The TTS service calls audio_started(); call.py calls user_text()."""

    def __init__(self, transcript=None, **kwargs):
        super().__init__(**kwargs)
        self.transcript = transcript
        self._seen: set[int] = set()   # every frame passes many processors: count each one once
        self.user_stop: float | None = None
        self.bot_speaking = False
        self._filler_done = self._answer_done = True
        self._pending_barge = False
        self.filler_s: list[float] = []
        self.answer_s: list[float] = []
        self.barge_ins = 0
        self.false_barge_ins = 0

    async def on_push_frame(self, data: FramePushed):
        frame = data.frame
        if not isinstance(frame, (VADUserStoppedSpeakingFrame, VADUserStartedSpeakingFrame,
                                  BotStartedSpeakingFrame, BotStoppedSpeakingFrame)):
            return
        if frame.id in self._seen:
            return
        self._seen.add(frame.id)
        if isinstance(frame, VADUserStoppedSpeakingFrame):
            self.user_stop = time.monotonic()
            self._filler_done = self._answer_done = False
        elif isinstance(frame, VADUserStartedSpeakingFrame):
            if self.bot_speaking:
                self.barge_ins += 1
                self._pending_barge = True
        elif isinstance(frame, BotStartedSpeakingFrame):
            self.bot_speaking = True
        elif isinstance(frame, BotStoppedSpeakingFrame):
            self.bot_speaking = False

    def audio_started(self, is_filler: bool) -> None:
        """First audio of a sentence is ready (called by the TTS service)."""
        if self.user_stop is None:
            return
        dt = round(time.monotonic() - self.user_stop, 2)
        if is_filler and not self._filler_done:
            self._filler_done = True
            self.filler_s.append(dt)
        elif not is_filler and not self._answer_done:
            self._answer_done = True
            self.answer_s.append(dt)
            if self.transcript:
                self.transcript.write("metric", f"answer audio after caller stopped {dt:.2f}s", answer_s=dt)

    def user_text(self, text: str) -> None:
        """The caller's turn ended with this text: decide whether a barge-in during it was real."""
        if self._pending_barge:
            self._pending_barge = False
            if is_false_barge_in(text):
                self.false_barge_ins += 1

    def summary(self) -> dict:
        med = (lambda v: round(statistics.median(v), 2) if v else None)
        return {"turns": len(self.answer_s),
                "answer_median_s": med(self.answer_s), "answer_p90_s": _pct(self.answer_s, 0.9),
                "filler_median_s": med(self.filler_s),
                "answers_over_1_5s": sum(1 for v in self.answer_s if v > 1.5),
                "barge_ins": self.barge_ins, "false_barge_ins": self.false_barge_ins}
