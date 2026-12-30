"""Local test without Asterisk or any phone: pretends to be Asterisk talking AudioSocket to our server.

It connects to phone/audiosocket_server.py, sends a UUID, streams silence (like a quiet phone
line) until the agent's greeting is over, then "says" one caller line (an MP3/WAV, resampled to
8 kHz), waits for the agent's answer, hangs up (0x00) and saves everything the agent said to a WAV.

Usage (server already running in another window):
    ...\\python.exe phone\\fake_asterisk.py
    ...\\python.exe phone\\fake_asterisk.py --audio S:\\Yousaf\\aimsbot-voice-agent\\work\\caller_1.mp3 --port 9092
"""

from __future__ import annotations

import argparse
import asyncio
import time
import uuid
import wave
from pathlib import Path

import av
import numpy as np

WORK = Path(r"S:\Yousaf\aimsbot-voice-agent\work")
RATE, FRAME_BYTES, FRAME_SECS = 8000, 320, 0.02
SPEECH_RMS = 300          # agent audio louder than this counts as "speaking"


def load_audio(path: Path) -> bytes:
    """Decode any audio file with PyAV to 8 kHz, 16-bit, mono."""
    chunks = []
    with av.open(str(path)) as container:
        resampler = av.AudioResampler(format="s16", layout="mono", rate=RATE)
        for frame in container.decode(audio=0):
            for out in resampler.resample(frame):
                chunks.append(out.to_ndarray().reshape(-1))
        for out in resampler.resample(None):
            chunks.append(out.to_ndarray().reshape(-1))
    return np.concatenate(chunks).astype(np.int16).tobytes()


class FakeAsterisk:
    def __init__(self, caller_pcm: bytes):
        self.caller = caller_pcm
        self.start = time.monotonic()
        self.agent_audio = bytearray()       # timeline of what the agent sent (silence where it sent nothing)
        self.last_speech_at = 0.0             # last time the agent's audio was loud
        self.first_speech_at = 0.0
        self.closed = False
        self.hangup_from_agent = False

    def t(self) -> float:
        return time.monotonic() - self.start

    def log(self, text: str) -> None:
        print(f"[{self.t():6.2f}s] {text}", flush=True)

    async def reader(self, r: asyncio.StreamReader) -> None:
        try:
            while True:
                header = await r.readexactly(3)
                length = int.from_bytes(header[1:3], "big")
                payload = await r.readexactly(length) if length else b""
                kind = header[0]
                if kind == 0x10:
                    pos = int(self.t() * RATE) * 2 - len(payload)
                    if pos > len(self.agent_audio):
                        self.agent_audio.extend(bytes(pos - len(self.agent_audio)))
                    self.agent_audio.extend(payload)
                    samples = np.frombuffer(payload, dtype=np.int16).astype(np.float32)
                    if samples.size and np.sqrt(np.mean(samples ** 2)) > SPEECH_RMS:
                        if not self.first_speech_at:
                            self.first_speech_at = self.t()
                        self.last_speech_at = self.t()
                elif kind == 0x00:
                    self.log("agent sent HANGUP (0x00)")
                    self.hangup_from_agent = True
                    break
                else:
                    self.log(f"message type 0x{kind:02x}, {length} bytes")
        except (asyncio.IncompleteReadError, ConnectionError):
            self.log("socket closed by the server")
        self.closed = True

    def agent_speaking(self, quiet_secs: float) -> bool:
        return self.last_speech_at > 0 and self.t() - self.last_speech_at < quiet_secs


async def send(w: asyncio.StreamWriter, kind: int, payload: bytes = b"") -> None:
    w.write(bytes([kind]) + len(payload).to_bytes(2, "big") + payload)
    await w.drain()


async def run(args) -> None:
    caller = load_audio(Path(args.audio))
    fake = FakeAsterisk(caller)
    r, w = await asyncio.open_connection(args.host, args.port)
    call_id = uuid.UUID(args.uuid) if args.uuid else uuid.uuid4()
    await send(w, 0x01, call_id.bytes)
    fake.log(f"connected, sent UUID {call_id}; caller line is {len(caller) / 2 / RATE:.1f}s")
    reader_task = asyncio.create_task(fake.reader(r))

    phase, line_pos, line_end_at, reply_start_at = "greeting", 0, 0.0, 0.0
    next_tick = time.monotonic()
    deadline = fake.t() + args.max_secs
    while not fake.closed and fake.t() < deadline:
        # One 20 ms frame per tick, every tick, like a real phone line.
        if phase == "talking":
            frame = caller[line_pos:line_pos + FRAME_BYTES]
            line_pos += FRAME_BYTES
            if line_pos >= len(caller):
                phase, line_end_at = "waiting_reply", fake.t()
                fake.log("caller finished the line; waiting for the agent's reply")
            frame = frame.ljust(FRAME_BYTES, b"\x00")
        else:
            frame = bytes(FRAME_BYTES)
        try:
            await send(w, 0x10, frame)
        except ConnectionError:
            break

        if phase == "greeting":
            if fake.first_speech_at and not fake.agent_speaking(1.5):
                fake.log(f"agent greeting heard (started at {fake.first_speech_at:.2f}s); caller starts talking")
                phase = "talking"
            elif not fake.first_speech_at and fake.t() > 45:
                fake.log("no greeting within 45 s; giving up")
                break
        elif phase == "waiting_reply":
            if not reply_start_at and fake.last_speech_at > line_end_at:
                reply_start_at = fake.last_speech_at
                fake.log(f"agent started replying {reply_start_at - line_end_at:.2f}s after the caller stopped "
                         "(the first sound may be a short filler like 'Okay.')")
            if reply_start_at and not fake.agent_speaking(args.reply_quiet_secs):
                fake.log(f"agent quiet for {args.reply_quiet_secs}s: reply finished")
                break
            if not reply_start_at and fake.t() - line_end_at > 30:
                fake.log("no reply within 30 s")
                break

        next_tick += FRAME_SECS
        await asyncio.sleep(max(0.0, next_tick - time.monotonic()))

    if not fake.closed:
        fake.log("caller hangs up (sending 0x00)")
        try:
            await send(w, 0x00)
        except ConnectionError:
            pass
        await asyncio.sleep(1.0)
    w.close()
    reader_task.cancel()

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(out), "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(RATE)
        wav.writeframes(bytes(fake.agent_audio))
    fake.log(f"saved {len(fake.agent_audio) / 2 / RATE:.1f}s of agent audio to {out}")


def main() -> None:
    ap = argparse.ArgumentParser(description="Fake Asterisk AudioSocket client for local tests.")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=9092)
    ap.add_argument("--audio", default=str(WORK / "caller_0.mp3"), help="what the caller says (any audio file)")
    ap.add_argument("--out", default=str(WORK / "fake_asterisk_out.wav"))
    ap.add_argument("--uuid", default="", help="call UUID (default: a random one -> default candidate)")
    ap.add_argument("--max-secs", type=float, default=90)
    ap.add_argument("--reply-quiet-secs", type=float, default=5.0)
    asyncio.run(run(ap.parse_args()))


if __name__ == "__main__":
    main()
