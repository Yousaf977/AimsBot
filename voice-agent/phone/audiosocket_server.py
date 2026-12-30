"""Phase 3: phone calls. Asterisk connects each answered call to this server with AudioSocket.

How a call flows:
    place_call.py -> Asterisk call file -> Asterisk rings the Android SIM gateway -> the candidate answers
    -> Asterisk runs AudioSocket(<uuid>, <this PC>:9092) -> this server -> run_call(...) (same agent as the web call)

AudioSocket protocol (Asterisk app_audiosocket / chan_audiosocket), over plain TCP:
    every message = 1 byte type + 2 bytes length (big-endian) + payload
    0x00 hangup (no payload)          0x01 UUID (16 bytes, always the first message from Asterisk)
    0x03 DTMF digit (1 ASCII byte)    0x10 audio: 16-bit signed linear, mono, 8 kHz (20 ms = 320 bytes)
    0xff error (1 byte error code)

Which candidate is called: place_call.py makes a new UUID for every call, writes
{uuid: candidate_id} into phone.calls_file (data/phone_calls.json) and puts the same UUID in the
Asterisk call file. Asterisk sends that UUID first, and this server looks the candidate up.
Unknown UUID (for example a call started by hand from the Asterisk console) -> call.candidate_id /
the demo candidate, exactly like the web call.

Run (from the hr-voice-agent folder):
    C:\\Users\\Operations\\aimsbot-voice-envs\\agent\\Scripts\\python.exe phone\\audiosocket_server.py
Options: --host 0.0.0.0 --port 9092 (defaults come from the phone: section of config.yaml)
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
import time
import uuid as uuidlib
from contextlib import suppress
from pathlib import Path

from loguru import logger

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from pipecat.audio.utils import create_stream_resampler  # noqa: E402
from pipecat.frames.frames import (  # noqa: E402
    CancelFrame,
    ClientConnectedFrame,
    EndFrame,
    Frame,
    InputAudioRawFrame,
    InterruptionFrame,
    OutputAudioRawFrame,
    StartFrame,
)
from pipecat.processors.frame_processor import FrameDirection, FrameProcessorSetup  # noqa: E402
from pipecat.transports.base_input import BaseInputTransport  # noqa: E402
from pipecat.transports.base_output import BaseOutputTransport  # noqa: E402
from pipecat.transports.base_transport import BaseTransport, TransportParams  # noqa: E402

from agent.call import run_call  # noqa: E402
from agent.settings import Settings, load_settings  # noqa: E402

KIND_HANGUP = 0x00
KIND_UUID = 0x01
KIND_DTMF = 0x03
KIND_AUDIO = 0x10
KIND_ERROR = 0xFF

PHONE_RATE = 8000                # AudioSocket audio is always 8 kHz slin
FRAME_BYTES = 320                # 20 ms at 8 kHz, 16-bit mono
FRAME_SECS = 0.02


class AudioSocketConnection:
    """One TCP connection from Asterisk: reads and writes AudioSocket messages."""

    def __init__(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter, write_timeout: float = 5.0):
        self.reader, self.writer = reader, writer
        self.write_timeout = write_timeout
        self.call_uuid = ""
        self.closing = False     # we are hanging up (so a closed socket is not "the candidate hung up")
        self.closed = False
        # Asterisk sends 50 audio frames a second from the moment the call is answered. The socket must
        # be read all the time, also while the pipeline is still starting, or Asterisk's writes stall.
        # Audio that arrives before the agent is ready is thrown away (accept_audio = False).
        self.inbox: asyncio.Queue[tuple[int, bytes] | None] = asyncio.Queue()
        self.accept_audio = False
        self._reader_task: asyncio.Task | None = None

    def start_reading(self) -> None:
        if not self._reader_task:
            self._reader_task = asyncio.create_task(self._read_loop())

    async def _read_loop(self) -> None:
        while True:
            msg = await self.read_message()
            if msg is None:
                break
            if msg[0] == KIND_AUDIO and not self.accept_audio:
                continue
            self.inbox.put_nowait(msg)
            if msg[0] == KIND_HANGUP:
                break
        self.inbox.put_nowait(None)

    async def read_message(self) -> tuple[int, bytes] | None:
        """Next (type, payload), or None when Asterisk closed the socket."""
        try:
            header = await self.reader.readexactly(3)
            length = int.from_bytes(header[1:3], "big")
            payload = await self.reader.readexactly(length) if length else b""
            return header[0], payload
        except (asyncio.IncompleteReadError, ConnectionError, OSError):
            return None

    async def send(self, kind: int, payload: bytes = b"") -> bool:
        if self.closed:
            return False
        try:
            self.writer.write(bytes([kind]) + len(payload).to_bytes(2, "big") + payload)
            await asyncio.wait_for(self.writer.drain(), self.write_timeout)
            return True
        except (ConnectionError, OSError, asyncio.TimeoutError) as e:
            logger.info(f"AudioSocket {self.call_uuid}: socket closed while sending ({e.__class__.__name__})")
            self.closed = True
            return False

    async def hangup(self) -> None:
        """Tell Asterisk to hang up (0x00), then close the socket. Safe to call more than once."""
        self.closing = True
        if not self.closed:
            await self.send(KIND_HANGUP)
        await self.close()

    async def close(self) -> None:
        self.closing = True
        if self.closed and self.writer.is_closing():
            return
        self.closed = True
        with suppress(Exception):
            self.writer.close()
            await asyncio.wait_for(self.writer.wait_closed(), 2)
        if self._reader_task and not self._reader_task.done():
            self._reader_task.cancel()


class AudioSocketInputTransport(BaseInputTransport):
    """Asterisk -> pipeline. 8 kHz slin is resampled to the pipeline rate (16 kHz) for Silero VAD and Whisper."""

    def __init__(self, transport: "AudioSocketTransport", conn: AudioSocketConnection, params: TransportParams, **kwargs):
        super().__init__(params, **kwargs)
        self._transport = transport
        self._conn = conn
        self._resampler = create_stream_resampler()
        self._receive_task = None
        self._warned_kinds: set[int] = set()

    async def start(self, frame: StartFrame):
        await super().start(frame)
        await self.set_transport_ready(frame)      # creates the audio queue push_audio_frame() needs
        if not self._receive_task:
            self._receive_task = self.create_task(self._receive())
        await self._transport.trigger("on_client_connected")
        await self.push_frame(ClientConnectedFrame())

    async def stop(self, frame: EndFrame):
        await super().stop(frame)
        await self._stop_receiving()

    async def cancel(self, frame: CancelFrame):
        await super().cancel(frame)
        await self._stop_receiving()

    async def cleanup(self):
        await super().cleanup()
        await self._stop_receiving()

    async def _stop_receiving(self):
        if self._receive_task:
            await self.cancel_task(self._receive_task)
            self._receive_task = None

    async def _receive(self):
        reason = "socket closed by Asterisk"
        self._conn.accept_audio = True
        while True:
            msg = await self._conn.inbox.get()
            if msg is None:
                break
            kind, payload = msg
            if kind == KIND_AUDIO:
                audio = await self._resampler.resample(payload, PHONE_RATE, self.sample_rate)
                if audio:
                    await self.push_audio_frame(
                        InputAudioRawFrame(audio=audio, sample_rate=self.sample_rate, num_channels=1))
            elif kind == KIND_HANGUP:
                reason = "hangup message from Asterisk"
                break
            elif kind == KIND_DTMF:
                logger.info(f"AudioSocket {self._conn.call_uuid}: DTMF {payload.decode(errors='replace')!r}")
            elif kind == KIND_ERROR:
                logger.warning(f"AudioSocket {self._conn.call_uuid}: error from Asterisk, code {payload.hex() or '?'}")
            elif kind not in self._warned_kinds and kind != KIND_UUID:
                self._warned_kinds.add(kind)
                logger.warning(f"AudioSocket {self._conn.call_uuid}: ignoring message type 0x{kind:02x} "
                               f"({len(payload)} bytes). Only 8 kHz slin (0x10) is supported.")
        if not self._conn.closing:
            logger.info(f"AudioSocket {self._conn.call_uuid}: call ended by the far side ({reason})")
            self._conn.closing = True
            await self._transport.trigger("on_client_disconnected")


class AudioSocketOutputTransport(BaseOutputTransport):
    """Pipeline -> Asterisk. Pipecat resamples to 8 kHz and cuts 20 ms chunks; here they are paced in real time."""

    def __init__(self, transport: "AudioSocketTransport", conn: AudioSocketConnection, params: TransportParams, **kwargs):
        super().__init__(params, **kwargs)
        self._transport = transport
        self._conn = conn
        self._buffer = bytearray()
        self._next_send_time = 0.0

    async def setup(self, setup: FrameProcessorSetup):
        await super().setup(setup)
        if self.sample_rate != PHONE_RATE:
            raise RuntimeError(f"AudioSocket output must be {PHONE_RATE} Hz, got {self.sample_rate}")

    async def start(self, frame: StartFrame):
        await super().start(frame)
        await self.set_transport_ready(frame)

    async def stop(self, frame: EndFrame):
        await super().stop(frame)       # waits until the queued audio (and end silence) has been sent
        logger.info(f"AudioSocket {self._conn.call_uuid}: agent ended the call, sending hangup")
        await self._conn.hangup()

    async def cancel(self, frame: CancelFrame):
        await super().cancel(frame)
        await self._conn.hangup()

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if isinstance(frame, InterruptionFrame):
            self._buffer.clear()        # candidate talked over the agent: drop what was not sent yet
            self._next_send_time = 0.0

    async def write_frame(self, frame: Frame) -> bool:
        if not isinstance(frame, OutputAudioRawFrame):
            return False
        if self._conn.closed:
            return False
        self._buffer.extend(frame.audio)
        while len(self._buffer) >= FRAME_BYTES:
            chunk = bytes(self._buffer[:FRAME_BYTES])
            del self._buffer[:FRAME_BYTES]
            if not await self._conn.send(KIND_AUDIO, chunk):
                return False
            await self._pace()
        return True

    async def _pace(self):
        """Sleep like a sound card would: Asterisk plays each 20 ms frame the moment it arrives."""
        now = time.monotonic()
        if self._next_send_time <= now:
            self._next_send_time = now + FRAME_SECS
            return
        await asyncio.sleep(self._next_send_time - now)
        self._next_send_time += FRAME_SECS


class AudioSocketTransport(BaseTransport):
    """Pipecat transport for one Asterisk AudioSocket call.

    Events (same names as the web transport, so run_call() works unchanged):
        on_client_connected(transport, call_uuid), on_client_disconnected(transport, call_uuid)
    """

    def __init__(self, conn: AudioSocketConnection, *, end_silence_secs: int = 1):
        super().__init__(name=f"AudioSocketTransport#{conn.call_uuid[:8]}")
        self._conn = conn
        params = TransportParams(
            audio_in_enabled=True,
            audio_out_enabled=True,
            audio_out_sample_rate=PHONE_RATE,
            audio_out_10ms_chunks=2,                 # 20 ms = 320 bytes, one AudioSocket frame
            audio_out_end_silence_secs=end_silence_secs,
        )
        self._input = AudioSocketInputTransport(self, conn, params)
        self._output = AudioSocketOutputTransport(self, conn, params)
        self._register_event_handler("on_client_connected")
        self._register_event_handler("on_client_disconnected")

    def input(self) -> AudioSocketInputTransport:
        return self._input

    def output(self) -> AudioSocketOutputTransport:
        return self._output

    def get_client_id(self, client) -> str:
        return str(client)

    async def trigger(self, event: str) -> None:
        await self._call_event_handler(event, self._conn.call_uuid)


def candidate_for(s: Settings, call_uuid: str) -> str | None:
    """The candidate id place_call.py stored for this call's UUID, or None (-> run_call's default)."""
    path = s.path("phone.calls_file", "data/phone_calls.json")
    try:
        calls = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    except (OSError, ValueError) as e:
        logger.warning(f"Could not read {path}: {e}")
        return None
    entry = calls.get(call_uuid) or {}
    cid = str(entry.get("candidate_id") or "").strip()
    return cid or None


class AudioSocketServer:
    def __init__(self, s: Settings, host: str, port: int, max_calls: int = 1):
        self.s, self.host, self.port, self.max_calls = s, host, port, max_calls
        self.active = 0

    async def handle(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        peer = writer.get_extra_info("peername")
        conn = AudioSocketConnection(reader, writer, float(self.s.get("phone.write_timeout_secs", 5)))
        try:
            msg = await asyncio.wait_for(conn.read_message(), 10)
        except asyncio.TimeoutError:
            msg = None
        if not msg or msg[0] != KIND_UUID or len(msg[1]) != 16:
            logger.warning(f"Connection from {peer} did not start with an AudioSocket UUID message; closing")
            await conn.close()
            return
        conn.call_uuid = str(uuidlib.UUID(bytes=msg[1]))
        conn.start_reading()
        if self.active >= self.max_calls:
            logger.warning(f"Call {conn.call_uuid} refused: already {self.active} call(s) running (phone.max_calls)")
            await conn.hangup()
            return
        candidate_id = candidate_for(self.s, conn.call_uuid)
        logger.info(f"Call {conn.call_uuid} from {peer}: candidate {candidate_id or '(default)'}")
        self.active += 1
        started = time.monotonic()
        try:
            transport = AudioSocketTransport(conn, end_silence_secs=int(self.s.get("phone.end_silence_secs", 1)))
            await run_call(transport, self.s, channel="phone", candidate_id=candidate_id)
        except Exception:  # noqa: BLE001 - one bad call must not stop the server
            logger.exception(f"Call {conn.call_uuid} failed")
        finally:
            self.active -= 1
            await conn.hangup()
            logger.info(f"Call {conn.call_uuid} finished after {time.monotonic() - started:.0f}s")

    async def serve(self) -> None:
        server = await asyncio.start_server(self.handle, self.host, self.port)
        addrs = ", ".join(str(sock.getsockname()) for sock in server.sockets)
        logger.info(f"AudioSocket server listening on {addrs} (max {self.max_calls} call(s) at a time). Ctrl+C stops it.")
        async with server:
            await server.serve_forever()


def warm_up(s: Settings) -> None:
    """Import the heavy libraries now, not when a candidate has just picked up the phone.

    Measured on this PC: the first call spent ~30 s importing the LLM/VAD libraries while the
    candidate would hear silence. After this warm-up a call starts in a few seconds.
    """
    started = time.monotonic()
    import pipecat.services.groq.llm  # noqa: F401
    import pipecat.services.groq.stt  # noqa: F401
    from pipecat.audio.vad.silero import SileroVADAnalyzer

    if s.get("llm.provider") == "gemini" or s.get("llm.backup_provider") == "gemini" or s.get("tts.backup") == "gemini":
        import pipecat.services.google.llm  # noqa: F401
    import agent.tts  # noqa: F401

    SileroVADAnalyzer()   # loads the ONNX runtime and the model file once
    logger.info(f"Warm-up done in {time.monotonic() - started:.1f}s")


def main() -> None:
    s = load_settings()
    ap = argparse.ArgumentParser(description="AudioSocket server: connects Asterisk phone calls to the HR agent.")
    ap.add_argument("--host", default=str(s.get("phone.audiosocket_host", "0.0.0.0")))
    ap.add_argument("--port", type=int, default=int(s.get("phone.audiosocket_port", 9092)))
    args = ap.parse_args()
    log_dir = ROOT / "logs"
    log_dir.mkdir(exist_ok=True)
    logger.add(log_dir / "phone_server.log", rotation="5 MB", retention=5, encoding="utf-8")
    warm_up(s)
    server = AudioSocketServer(s, args.host, args.port, int(s.get("phone.max_calls", 1)))
    with suppress(KeyboardInterrupt):
        asyncio.run(server.serve())


if __name__ == "__main__":
    main()
