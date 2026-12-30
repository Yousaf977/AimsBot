"""Cloned-voice server for Google Colab (free T4 GPU).

Speaks English text in the HR person's voice with Qwen3-TTS (0.6B Base, via faster-qwen3-tts)
and streams raw 16-bit mono PCM back as it is generated, so the agent can start playing fast.

  POST /tts     {"text": "...", "language": "English"}   header X-Clone-Key: <key>
                -> audio/L16 stream, sample rate in the X-Sample-Rate header
  GET  /health  -> {"ok": true, "model": ..., "sample_rate": ...}

Needs reference.wav (the HR recording, 10-30 s) and reference.txt (its exact words) next to it.
"""

from __future__ import annotations

import os
import queue
import threading
import time

import numpy as np
from fastapi import FastAPI, Header, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

MODEL_ID = os.environ.get("CLONE_MODEL", "Qwen/Qwen3-TTS-12Hz-0.6B-Base")
KEY = os.environ.get("CLONE_KEY", "")
REF_WAV = os.environ.get("REF_WAV", "reference.wav")
REF_TXT = os.environ.get("REF_TXT", "reference.txt")
CHUNK_STEPS = int(os.environ.get("CHUNK_STEPS", "4"))  # 4 steps = ~0.33 s of audio per chunk

app = FastAPI()
_lock = threading.Lock()  # one GPU job at a time
STATE: dict = {}


def _to_int16(chunk) -> bytes:
    if hasattr(chunk, "detach"):  # torch tensor
        chunk = chunk.detach().float().cpu().numpy()
    arr = np.asarray(chunk, dtype=np.float32).reshape(-1)
    if arr.size and np.abs(arr).max() > 1.5:  # already int-scaled
        return arr.astype(np.int16).tobytes()
    return (np.clip(arr, -1.0, 1.0) * 32767).astype(np.int16).tobytes()


def _clone_kwargs() -> dict:
    """Voice prompt built once from the reference clip; raw ref audio as a fallback."""
    if STATE.get("prompt") is not None:
        return {"voice_clone_prompt": STATE["prompt"]}
    return {"ref_audio": REF_WAV, "ref_text": STATE["ref_text"]}


def _max_tokens(text: str) -> int:
    """Stop runaway audio on short lines ("Okay." once ran for 140 s): ~15 chars a second, 12 tokens a second, 2x slack."""
    return int(36 + len(text) / 15 * 12 * 2)


class _PlainQwen:
    """Backup with the same calls, using the official qwen-tts (no streaming): GPU if there is one, else CPU (slow)."""

    def __init__(self, model_id):
        import torch
        from qwen_tts import Qwen3TTSModel

        gpu = torch.cuda.is_available()
        self.device = "cuda" if gpu else "cpu"
        self.model = Qwen3TTSModel.from_pretrained(
            model_id, device_map=self.device, dtype=torch.float16 if gpu else torch.float32)

    def warmup(self, **_):
        pass

    def generate_voice_clone(self, **kw):
        wavs, sr = self.model.generate_voice_clone(**kw)
        return wavs, sr

    def generate_voice_clone_streaming(self, chunk_size=None, **kw):
        wavs, sr = self.model.generate_voice_clone(**kw)
        yield wavs[0], sr, None


@app.on_event("startup")
def load() -> None:
    STATE["ref_text"] = open(REF_TXT, encoding="utf-8").read().strip()
    t = time.time()
    try:
        import torch
        from faster_qwen3_tts import FasterQwen3TTS

        if not torch.cuda.is_available():
            raise RuntimeError("no CUDA GPU")
        want = os.environ.get("CLONE_DTYPE", "")
        if not want:
            want = "bfloat16" if torch.cuda.get_device_capability()[0] >= 8 else "float32"  # T4: float16 overflows (NaN), bf16 is emulated
        model = FasterQwen3TTS.from_pretrained(MODEL_ID, dtype=getattr(torch, want))
        STATE["dtype"] = want
        STATE["backend"] = f"faster-qwen3-tts (GPU {want}, streaming)"
    except Exception as e:  # noqa: BLE001
        print(f"faster-qwen3-tts unavailable ({e!r}); using plain qwen-tts (no streaming)", flush=True)
        model = _PlainQwen(MODEL_ID)
        STATE["backend"] = f"qwen-tts ({model.device}, no streaming)"
    STATE["model"] = model
    try:
        STATE["prompt"] = model.model.create_voice_clone_prompt(
            ref_audio=REF_WAV, ref_text=STATE["ref_text"], x_vector_only_mode=False)
    except Exception as e:  # noqa: BLE001
        print(f"create_voice_clone_prompt failed ({e!r}); passing the reference clip on every call")
        STATE["prompt"] = None
    try:
        model.warmup(prefill_len=100)
    except Exception as e:  # noqa: BLE001
        print(f"warmup skipped: {e!r}")
    # One short line so the first real request is fast, and to learn the sample rate.
    _, sr = model.generate_voice_clone(text="Hello.", language="English", max_new_tokens=_max_tokens("Hello."), **_clone_kwargs())
    STATE["sr"] = int(sr)
    print(f"Model ready in {time.time() - t:.0f}s, sample rate {sr}")


class TTSRequest(BaseModel):
    text: str
    language: str = "English"


@app.get("/health")
def health():
    return {"ok": "sr" in STATE, "model": MODEL_ID, "backend": STATE.get("backend"), "sample_rate": STATE.get("sr")}


@app.post("/tts")
def tts(req: TTSRequest, x_clone_key: str = Header(default="")):
    if KEY and x_clone_key != KEY:
        raise HTTPException(401, "bad key")
    if "model" not in STATE:
        raise HTTPException(503, "model still loading")
    text = req.text.strip()
    if not text:
        raise HTTPException(400, "empty text")

    q: queue.Queue = queue.Queue(maxsize=64)

    def work():
        started = time.time()
        first = None
        try:
            with _lock:
                gen = STATE["model"].generate_voice_clone_streaming(
                    text=text, language=req.language, chunk_size=CHUNK_STEPS, max_new_tokens=_max_tokens(text), **_clone_kwargs())
                for item in gen:
                    chunk = item[0] if isinstance(item, tuple) else item
                    if first is None:
                        first = time.time() - started
                    q.put(_to_int16(chunk))
        except Exception as e:  # noqa: BLE001
            print(f"generation failed: {e!r}")
        finally:
            q.put(None)
            print(f"tts first audio {first if first is not None else -1:.2f}s, "
                  f"total {time.time() - started:.2f}s: {text[:60]}")

    threading.Thread(target=work, daemon=True).start()

    def stream():
        while True:
            b = q.get()
            if b is None:
                return
            yield b

    return StreamingResponse(stream(), media_type="audio/L16",
                             headers={"X-Sample-Rate": str(STATE["sr"])})
