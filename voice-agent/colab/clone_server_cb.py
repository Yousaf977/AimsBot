"""Cloned-voice server for Google Colab using Chatterbox Turbo / Nano (MIT licence, English).

Same API as clone_server.py, so the agent does not change:
  GET  /health -> {"ok": true, "backend": ..., "sample_rate": 24000}
  POST /tts    {"text": "...", "language": "English"}  (header X-Clone-Key)
               -> audio/L16 stream (16-bit mono PCM), header X-Sample-Rate

Chatterbox has no token streaming, so long sentences are cut at commas and each piece is sent
as soon as it is made: the first piece plays while the next is being generated.

Env: CB_MODEL=turbo|nano (default turbo), CLONE_KEY, REF_WAV, REF_TXT (unused, kept for parity).
Every generated clip carries Resemble AI's inaudible Perth watermark (left on deliberately).
"""
from __future__ import annotations

import functools
import os
import queue
import re
import threading
import time

import numpy as np
from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

KEY = os.environ.get("CLONE_KEY", "")
REF_WAV = os.environ.get("REF_WAV", "reference.wav")
CB_MODEL = os.environ.get("CB_MODEL", "turbo").lower()
SR = 24000

app = FastAPI()
STATE: dict = {}
LOCK = threading.Lock()


class TTSRequest(BaseModel):
    text: str
    language: str = "English"


def _pieces(text: str) -> list[str]:
    """Cut at , ; : when both sides are long enough, so the first piece is short and fast."""
    parts = [p.strip() for p in re.split(r"(?<=[,;:])\s+", text.strip()) if p.strip()]
    out: list[str] = []
    for p in parts:
        if out and (len(out[-1]) < 18 or len(p) < 12):
            out[-1] = f"{out[-1]} {p}"
        else:
            out.append(p)
    return out or [text.strip()]


def _max_len(text: str) -> int:
    """Speech tokens are 25 a second; ~15 chars a second of speech; 2x slack. Stops runaway audio."""
    return int(50 + len(text) / 15 * 25 * 2)


def _pcm16(wav) -> bytes:
    arr = wav.squeeze().detach().cpu().numpy() if hasattr(wav, "detach") else np.asarray(wav).squeeze()
    return (np.clip(arr, -1.0, 1.0) * 32767).astype(np.int16).tobytes()


def _generate(text: str):
    model = STATE["model"]
    if STATE["name"] in ("turbo", "nano"):
        model.t3.inference_turbo = functools.partial(STATE["orig_infer"][STATE["name"]], max_gen_len=_max_len(text))
        return model.generate(text)
    return model.generate(text, exaggeration=STATE.get("exaggeration", 0.5), cfg_weight=STATE.get("cfg", 0.5))


def _load(name: str):
    """Load (once) and select turbo | nano | original, conditioned on the current reference clip."""
    import torch

    device = "cuda" if torch.cuda.is_available() else "cpu"
    if name not in STATE["models"]:
        if name == "original":
            from chatterbox.tts import ChatterboxTTS
            m = ChatterboxTTS.from_pretrained(device=device)
        else:
            from chatterbox.tts_turbo import ChatterboxTurboTTS
            kw = {"nano": True} if name == "nano" else {}  # older releases have no nano argument
            m = ChatterboxTurboTTS.from_pretrained(device=device, **kw)
            STATE["orig_infer"][name] = m.t3.inference_turbo
        STATE["models"][name] = m
    m = STATE["models"][name]
    if name == "original":
        m.prepare_conditionals(STATE["ref"], exaggeration=STATE.get("exaggeration", 0.5))
    else:
        m.prepare_conditionals(STATE["ref"])
    STATE.update(model=m, name=name, backend=f"chatterbox-{name} ({device})")


@app.on_event("startup")
def load() -> None:
    t = time.time()
    STATE.update(models={}, orig_infer={}, ref=REF_WAV)
    _load(CB_MODEL)
    for line in ("Hello there.", "Thank you, have a good day."):  # warm up kernels
        _generate(line)
    print(f"Model ready in {time.time() - t:.0f}s: {STATE['backend']}", flush=True)


@app.get("/health")
def health():
    return {"ok": "model" in STATE, "backend": STATE.get("backend"), "ref": STATE.get("ref"), "sample_rate": SR}


def _check(key: str):
    if KEY and key != KEY:
        raise HTTPException(401, "bad key")


@app.post("/ref")
async def set_ref(request: Request, name: str = "custom", x_clone_key: str = Header(default="")):
    """Body = a WAV file. It becomes the voice reference for every model from now on."""
    _check(x_clone_key)
    path = f"ref_{re.sub(r'[^a-z0-9_-]', '', name.lower()) or 'custom'}.wav"
    open(path, "wb").write(await request.body())
    with LOCK:
        STATE["ref"] = path
        _load(STATE["name"])
    return {"ok": True, "ref": path, "backend": STATE["backend"]}


@app.post("/model")
def set_model(name: str, exaggeration: float = 0.5, cfg: float = 0.5, x_clone_key: str = Header(default="")):
    """Switch to turbo | nano | original (original also takes exaggeration and cfg)."""
    _check(x_clone_key)
    if name not in ("turbo", "nano", "original"):
        raise HTTPException(400, "name must be turbo, nano or original")
    t = time.time()
    with LOCK:
        STATE.update(exaggeration=exaggeration, cfg=cfg)
        _load(name)
        _generate("Hello there.")
    return {"ok": True, "backend": STATE["backend"], "load_secs": round(time.time() - t, 1)}


@app.post("/tts")
def tts(req: TTSRequest, x_clone_key: str = Header(default="")):
    _check(x_clone_key)
    text = req.text.strip()
    if not text:
        raise HTTPException(400, "empty text")
    q: queue.Queue = queue.Queue(maxsize=16)

    def work():
        t0 = time.time()
        first = None
        made = 0.0
        try:
            with LOCK:
                for piece in _pieces(text):
                    pcm = _pcm16(_generate(piece))
                    first = first or time.time() - t0
                    made += len(pcm) / 2 / SR
                    q.put(pcm)
        except Exception as e:  # noqa: BLE001
            print(f"TTS error: {e!r}", flush=True)
        finally:
            q.put(None)
            print(f"TTS {text[:50]!r}: first {first or 0:.2f}s, {made:.1f}s audio in {time.time()-t0:.2f}s", flush=True)

    threading.Thread(target=work, daemon=True).start()

    def stream():
        while (chunk := q.get()) is not None:
            yield chunk

    return StreamingResponse(stream(), media_type="audio/L16", headers={"X-Sample-Rate": str(SR)})
