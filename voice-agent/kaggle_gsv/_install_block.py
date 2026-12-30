def step(msg): print(f"\n[{(time.time()-T0)/60:4.1f} min] {msg}", flush=True)
def run(cmd, log, env=None, cwd=R, show=0):
    """Run a shell command into a log; on failure show the end of the log and stop."""
    with open(log, "w") as f:
        p = subprocess.run(cmd, shell=True, cwd=cwd, env=env, stdout=f, stderr=subprocess.STDOUT, executable="/bin/bash")
    txt = open(log, errors="replace").read()
    if show: print(txt[-show:])
    if p.returncode != 0:
        print(txt[-4000:]); raise SystemExit(f"FAILED: {log}  -> send this error to Claude.")
    return txt

step("1/7 Getting GPT-SoVITS code...")
if not os.path.exists(R):
    run(f"git clone -q https://github.com/RVC-Boss/GPT-SoVITS.git {R} && cd {R} && (git checkout -q 6d51ffc || true)", W + "/clone.log", cwd=W)

step("2/7 Installing (8-12 minutes, longest step)...")
if not os.path.exists(W + "/env_ok"):
    run(f"pip -q install uv && uv venv -q --python 3.10 {W}/env", W + "/venv.log", cwd=W)
    run(f"uv pip install -q --python {PY} torch==2.6.0 torchaudio==2.6.0 --index-url https://download.pytorch.org/whl/cu124", W + "/torch.log")
    reqs = [l.strip() for l in open(R + "/requirements.txt") if l.strip() and not l.startswith("--")]
    open(W + "/req.txt", "w").write("\n".join(reqs) + "\n")
    p = subprocess.run(f"uv pip install -q --python {PY} -r {W}/req.txt", shell=True, cwd=R, capture_output=True, text=True)
    if p.returncode != 0:   # one bad package must not stop the rest: install them one by one
        print("   (bulk install failed, installing one by one)")
        bad = []
        for r in reqs:
            q = subprocess.run(f"uv pip install -q --python {PY} '{r}'", shell=True, cwd=R, capture_output=True, text=True)
            if q.returncode != 0: bad.append(r)
        print("   skipped:", bad or "none")
    run(f"uv pip install -q --python {PY} --no-deps -r extra-req.txt && uv pip install -q --python {PY} httpx", W + "/extra.log")
    run(f'uv pip install -q --python {PY} "gradio==4.44.1"', W + "/gradio.log")  # an old gradio 3 breaks the scripts
    open(W + "/env_ok", "w").write("ok")

tv = subprocess.run(f"{PY} -c 'import torch; print(torch.__version__)'", shell=True, capture_output=True, text=True).stdout.strip()
if tv < "2.6":   # new transformers refuses to load the base models with an older torch
    print(f"   updating torch {tv} -> 2.6.0 (1-2 minutes)...")
    run(f"uv pip install -q --python {PY} torch==2.6.0 torchaudio==2.6.0 --index-url https://download.pytorch.org/whl/cu124", W + "/torch.log")
if subprocess.run(f"{PY} -c 'import gradio.components'", shell=True, capture_output=True).returncode != 0:
    print("   fixing gradio version...")
    run(f'uv pip install -q --python {PY} "gradio==4.44.1"', W + "/gradio.log")

if subprocess.run(f"{PY} -c 'import resampy, einops, pandas, typeguard'", shell=True, capture_output=True).returncode != 0:
    print("   adding missing helper packages...")
    run(f"uv pip install -q --python {PY} resampy einops pandas typeguard", W + "/helpers.log")

step("3/7 Downloading the base models (2-4 minutes)...")
HF = "https://huggingface.co/XXXXRT/GPT-SoVITS-Pretrained/resolve/main"
if not os.path.exists(R + "/GPT_SoVITS/pretrained_models/sv"):
    run(f"wget -q {HF}/pretrained_models.zip -O pm.zip && unzip -q -o pm.zip -d GPT_SoVITS && rm pm.zip", W + "/pm.log")
if not os.path.exists(R + "/GPT_SoVITS/text/G2PWModel"):
    run(f"wget -q {HF}/G2PWModel.zip -O g2pw.zip && unzip -q -o g2pw.zip -d GPT_SoVITS/text && rm g2pw.zip", W + "/g2pw.log")
if not os.path.exists(W + "/env/nltk_data"):
    run(f"wget -q {HF}/nltk_data.zip -O nltk.zip && unzip -q -o nltk.zip -d {W}/env && rm nltk.zip", W + "/nltk.log")
PM = R + "/GPT_SoVITS/pretrained_models"
for f in ["v2Pro/s2Gv2ProPlus.pth", "v2Pro/s2Dv2ProPlus.pth", "s1v3.ckpt", "sv/pretrained_eres2netv2w24s4ep4.ckpt",
          "chinese-hubert-base", "chinese-roberta-wwm-ext-large"]:
    if not os.path.exists(f"{PM}/{f}"): raise SystemExit(f"Missing base model {f}: send this to Claude.")

