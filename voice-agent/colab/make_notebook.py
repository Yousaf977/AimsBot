"""Builds HR_voice_clone.ipynb (Google Colab) from clone_server.py. Run after editing the server."""

import json
from pathlib import Path

HERE = Path(__file__).parent
server = (HERE / "clone_server.py").read_text(encoding="utf-8")


def md(text):
    return {"cell_type": "markdown", "metadata": {}, "source": text.strip().splitlines(True)}


def code(text):
    return {"cell_type": "code", "metadata": {}, "execution_count": None, "outputs": [],
            "source": text.strip().splitlines(True)}


cells = [
    md("""
# AIMS HR voice: cloned voice server (free Colab GPU)

1. **Runtime → Change runtime type → T4 GPU**, then **Runtime → Run all**.
2. Cell 3 asks for two files: `reference.wav` and `reference.txt`
   (from `S:\\Yousaf\\aimsbot-voice-agent\\hr-voice-agent\\voices\\hr\\`).
3. Cell 4 ("Start the server") prints two lines. Paste them into `hr-voice-agent\\.env`, set `mode: "cloned"` in
   `config.yaml` and restart the agent.
4. Keep this tab open during the demo. Colab stops after ~90 minutes idle or ~12 hours; then run all again
   (the address changes, so paste the new lines into `.env`).

The recording stays in this Colab session only and is deleted when the session ends.
"""),
    code("""
# 1. Check the GPU
!nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv
"""),
    code("""
# 2. Install (about 2-3 minutes)
!pip -q install faster-qwen3-tts "qwen-tts==0.1.1" "transformers==4.57.3" "accelerate==1.12.0" fastapi "uvicorn[standard]" soundfile
import torch
print("torch", torch.__version__, "CUDA ok:", torch.cuda.is_available())
if not torch.cuda.is_available():
    # Colab T4 driver too old for the newest torch: install the matching build, then restart.
    !pip -q install "torch==2.5.1" "torchaudio==2.5.1" --index-url https://download.pytorch.org/whl/cu124
    print("Installed torch 2.5.1. Now: Runtime -> Restart session, then Run all again.")
"""),
    code("""
# 3. Upload reference.wav and reference.txt
import os
from google.colab import files
os.makedirs("/content/hr", exist_ok=True)
os.chdir("/content/hr")
if not (os.path.exists("reference.wav") and os.path.exists("reference.txt")):
    for name, data in files.upload().items():
        open(name, "wb").write(data)
print(sorted(os.listdir(".")))
print("Reference text:", open("reference.txt", encoding="utf-8").read()[:300])
"""),
    code("%%writefile /content/hr/clone_server.py\n" + server),
    code("""
# 4. Start the server and a free public address (Cloudflare quick tunnel, no account needed)
import os, re, secrets, subprocess, time, urllib.request, json
os.chdir("/content/hr")
KEY = os.environ.get("CLONE_KEY") or secrets.token_hex(16)
os.environ["CLONE_KEY"] = KEY
server = subprocess.Popen("uvicorn clone_server:app --host 127.0.0.1 --port 8000 > server.log 2>&1", shell=True, env=os.environ)

print("Loading the model (first time ~2-4 minutes)...")
for _ in range(400):
    time.sleep(3)
    try:
        h = json.load(urllib.request.urlopen("http://127.0.0.1:8000/health", timeout=3))
        if h.get("ok"):
            print("Model ready:", h); break
    except Exception:
        pass
else:
    print(open("server.log").read()[-3000:])
    raise SystemExit("Server did not start; see the log above.")

if not os.path.exists("cloudflared"):
    !wget -q -O cloudflared https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 && chmod +x cloudflared
tunnel = subprocess.Popen("./cloudflared tunnel --no-autoupdate --url http://127.0.0.1:8000 > tunnel.log 2>&1", shell=True)
url = None
for _ in range(60):
    time.sleep(1)
    m = re.search(r"https://[a-z0-9-]+\\.trycloudflare\\.com", open("tunnel.log").read())
    if m:
        url = m.group(0); break
print("\\nPaste these two lines into hr-voice-agent\\\\.env :\\n")
print(f"CLONE_TTS_URL={url}")
print(f"CLONE_TTS_KEY={KEY}")
"""),
    code("""
# 5. (optional) Test: make one sentence and play it here
import requests, numpy as np, IPython.display as ipd, time
t = time.time()
r = requests.post("http://127.0.0.1:8000/tts", json={"text": "Assalam-o-Alaikum! This is AIMS Technologies HR calling. Do you have two minutes to talk?"},
                  headers={"X-Clone-Key": KEY}, stream=True)
first, pcm = None, b""
for c in r.iter_content(4096):
    first = first or time.time() - t
    pcm += c
sr = int(r.headers["X-Sample-Rate"])
print(f"first audio {first:.2f}s, total {time.time()-t:.2f}s")
ipd.Audio(np.frombuffer(pcm, dtype=np.int16), rate=sr)
"""),
    code("""
# 6. (optional) Server log, to see timings during the demo
print(open("/content/hr/server.log").read()[-4000:])
"""),
]

nb = {"cells": cells, "metadata": {"accelerator": "GPU", "colab": {"gpuType": "T4", "provenance": []},
                                   "kernelspec": {"name": "python3", "display_name": "Python 3"}},
      "nbformat": 4, "nbformat_minor": 0}
(HERE / "HR_voice_clone.ipynb").write_text(json.dumps(nb, indent=1, ensure_ascii=False), encoding="utf-8")
print("written", HERE / "HR_voice_clone.ipynb")
