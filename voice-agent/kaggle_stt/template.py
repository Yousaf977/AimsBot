# Whisper large-v3 on Kaggle's free GPU, with the same address format as Groq. Stops itself when unused.
KEY = "@@KEY@@"
SUB = "aims-stt-" + KEY[:8]
IDLE_MIN, MAX_MIN = 25, 180
import os, re, subprocess, sys, time, threading
T0 = time.time()
def say(*a): print(f"[{(time.time() - T0) / 60:5.1f} min]", *a, flush=True)
W = "/kaggle/working"; os.chdir(W)
subprocess.run([sys.executable, "-m", "pip", "install", "-q", "faster-whisper", "fastapi", "uvicorn", "python-multipart",
                "nvidia-cublas-cu12", "nvidia-cudnn-cu12==9.*"], check=True)
if "STT_CHILD" not in os.environ:  # the CUDA libraries must be on the path before Python starts
    import importlib.util, site
    libs = [f"{p}/nvidia/{n}/lib" for p in site.getsitepackages() for n in ("cublas", "cudnn") if os.path.isdir(f"{p}/nvidia/{n}/lib")]
    env = dict(os.environ, STT_CHILD="1", LD_LIBRARY_PATH=":".join(libs + [os.environ.get("LD_LIBRARY_PATH", "")]))
else:
    env = dict(os.environ)
SERVER = r'''
import hmac, io, os, time, threading
from fastapi import FastAPI, File, Form, Header, HTTPException, UploadFile
from faster_whisper import WhisperModel
KEY = os.environ["STT_KEY"]
model = WhisperModel("large-v3", device="cuda", compute_type="float16")
lock = threading.Lock(); app = FastAPI(); last = {"t": time.time()}
import numpy as np
list(model.transcribe(np.zeros(16000, dtype=np.float32), language="ur")[0])  # warm-up
@app.get("/health")
def health(): return {"ok": True, "model": "large-v3", "idle": round(time.time() - last["t"])}
@app.post("/v1/audio/transcriptions")
def tr(file: UploadFile = File(...), language: str = Form(None), prompt: str = Form(None), authorization: str = Header("")):
    if not hmac.compare_digest(authorization, "Bearer " + KEY): raise HTTPException(401)
    last["t"] = t = time.time()
    with lock:
        segs, info = model.transcribe(io.BytesIO(file.file.read()), language=language or None, initial_prompt=prompt or None, beam_size=5,
                                      temperature=0.0, condition_on_previous_text=False, without_timestamps=True)
        segs = list(segs)
    return {"text": "".join(s.text for s in segs), "language": info.language, "duration": info.duration, "secs": round(time.time() - t, 3),
            "segments": [{"text": s.text, "avg_logprob": s.avg_logprob, "no_speech_prob": s.no_speech_prob} for s in segs]}
'''
open(f"{W}/server.py", "w").write(SERVER)
say("loading the model")
srv = subprocess.Popen([sys.executable, "-m", "uvicorn", "server:app", "--host", "127.0.0.1", "--port", "8000", "--log-level", "warning"], env=dict(env, STT_KEY=KEY), cwd=W)
import urllib.request, json
def health():
    try: return json.load(urllib.request.urlopen("http://127.0.0.1:8000/health", timeout=5))
    except Exception: return None
while not health():
    if srv.poll() is not None: sys.exit("Server failed")
    time.sleep(3)
say("model ready")
subprocess.Popen(f"nohup npx -y localtunnel --port 8000 --subdomain {SUB} > {W}/lt.log 2>&1 &", shell=True, cwd=W)
subprocess.Popen(f"nohup ssh -T -p 443 -o StrictHostKeyChecking=no -o ServerAliveInterval=30 -R0:127.0.0.1:8000 a.pinggy.io > {W}/pinggy.log 2>&1 &", shell=True, cwd=W)
subprocess.run(f"wget -q https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -O {W}/cloudflared && chmod +x {W}/cloudflared", shell=True)
subprocess.Popen(f"nohup {W}/cloudflared tunnel --no-autoupdate --protocol http2 --url http://127.0.0.1:8000 > {W}/cf.log 2>&1 &", shell=True, cwd=W)
seen = set()
while time.time() - T0 < MAX_MIN * 60:
    for log, pat in (("lt.log", r"https://[a-z0-9-]+\.loca\.lt"), ("pinggy.log", r"https://[a-z0-9.-]+\.pinggy[a-z.-]*\.(?:link|net|online)"), ("cf.log", r"https://[a-z0-9-]+\.trycloudflare\.com")):
        try: found = re.findall(pat, open(f"{W}/{log}").read())
        except OSError: found = []
        for u in found:
            if u not in seen:
                seen.add(u); print("URL", log.split(".")[0].upper(), u, flush=True)
    h = health()
    if srv.poll() is not None: sys.exit("Server stopped")
    if h and h["idle"] > IDLE_MIN * 60: say("unused, stopping to save GPU time"); break
    time.sleep(15)
srv.terminate()
