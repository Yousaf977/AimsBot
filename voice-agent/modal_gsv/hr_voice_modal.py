"""HR cloned voice on Modal (GPT-SoVITS v2ProPlus fine-tuned on the HR recording).

    modal run hr_voice_modal.py::train      # upload the recording, prepare it and train (~20-30 min on a T4)
    modal deploy hr_voice_modal.py          # serve it: same /health and /tts API as the old Colab server

Training data and trained weights live in the Modal volume "aims-hr-voice", so a redeploy needs no new training.
The bot's CLONE_TTS_KEY is passed in as a Modal secret at deploy time; it is never written into this file."""
import json, os, pathlib, subprocess, sys, time

import modal

HERE = pathlib.Path(__file__).resolve().parent
HV = HERE.parent                      # hr-voice-agent
WORK = HV.parent / "work"
R = "/opt/GPT-SoVITS"
V = "v2ProPlus"
PM = R + "/GPT_SoVITS/pretrained_models"
HF = "https://huggingface.co/XXXXRT/GPT-SoVITS-Pretrained/resolve/main"
REF_I = 5
S2_EPOCHS, S1_EPOCHS = 12, 15


image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("git", "ffmpeg", "wget", "unzip", "build-essential")
    .run_commands(
        f"git clone -q https://github.com/RVC-Boss/GPT-SoVITS.git {R} && cd {R} && (git checkout -q 6d51ffc || true)",
        "pip install -q uv",
        "uv pip install --system -q torch==2.6.0 torchaudio==2.6.0 --index-url https://download.pytorch.org/whl/cu124",
    )
)
# write the installer as a file to avoid shell quoting trouble
image = (
    image.run_commands("mkdir -p /opt/tools")
    .add_local_file(str(HERE / "install_reqs.py"), "/opt/tools/install_reqs.py", copy=True)
    .run_commands(
        "python /opt/tools/install_reqs.py",
        f"cd {R} && uv pip install --system -q --no-deps -r extra-req.txt",
        'uv pip install --system -q "gradio==4.44.1" httpx resampy einops pandas typeguard fastapi "uvicorn[standard]" pyyaml',
        f"cd {R} && wget -q {HF}/pretrained_models.zip -O pm.zip && unzip -q -o pm.zip -d GPT_SoVITS && rm pm.zip",
        f"cd {R} && wget -q {HF}/G2PWModel.zip -O g2pw.zip && unzip -q -o g2pw.zip -d GPT_SoVITS/text && rm g2pw.zip",
        f"cd /usr/local && wget -q {HF}/nltk_data.zip -O nltk.zip && unzip -q -o nltk.zip && rm nltk.zip",
        # the HR person's city names: the model does not know "Faisalabad"
        f"printf '\\nFAISALABAD F AY1 S AH0 L AA0 B AA2 D\\n' >> {R}/GPT_SoVITS/text/engdict-hot.rep",
    )
    .env({"MPLBACKEND": "Agg", "PYTHONPATH": f"{R}:{R}/GPT_SoVITS", "version": V, "is_half": "True"})
    .add_local_file(str(HV / "colab" / "gsv_adapter.py"), "/opt/tools/gsv_adapter.py")
)

app = modal.App("aims-hr-voice")
vol = modal.Volume.from_name("aims-hr-voice", create_if_missing=True)
VOL = "/vol"
D = VOL + "/data"; EXP = VOL + "/logs/hr"


def _link_dirs():
    """Training scripts write next to the code; point those folders at the volume so results persist."""
    for sub in (f"SoVITS_weights_{V}", f"GPT_weights_{V}", "logs"):
        os.makedirs(f"{VOL}/{sub}", exist_ok=True)
        p = f"{R}/{sub}"
        if not os.path.islink(p):
            if os.path.isdir(p):
                subprocess.run(["rm", "-rf", p])
            os.symlink(f"{VOL}/{sub}", p)
    os.makedirs(R + "/TEMP", exist_ok=True)


def _run(cmd, log, env):
    with open(log, "w") as f:
        p = subprocess.run(cmd, shell=True, cwd=R, env=env, stdout=f, stderr=subprocess.STDOUT, executable="/bin/bash")
    if p.returncode:
        print(open(log, errors="replace").read()[-4000:])
        raise RuntimeError(f"failed: {cmd}")


@app.function(image=image, gpu="T4", volumes={VOL: vol}, timeout=3600)
def train_remote(audio: bytes, segs: list, retrain: bool = False):
    import glob, yaml
    _link_dirs()
    os.makedirs(D + "/wavs", exist_ok=True)
    open(D + "/hr.ogg", "wb").write(audio)
    lines = []
    for i, s in enumerate(segs):
        name = f"hr_{i:02d}.wav"
        subprocess.run(f"ffmpeg -v error -y -ss {s['start']} -to {s['end']} -i {D}/hr.ogg -ac 1 -ar 32000 {D}/wavs/{name}", shell=True, check=True)
        lines.append(f"{name}|hr|en|{s['text']}")
    for name, a, b in [("refA", 20.62, 23.95), ("refB", 73.05, 79.55)]:  # clips where she says the city names
        subprocess.run(f"ffmpeg -v error -y -ss {a} -to {b} -i {D}/hr.ogg -ac 1 -ar 32000 {D}/wavs/{name}.wav", shell=True, check=True)
    open(D + "/hr.list", "w", encoding="utf-8").write("\n".join(lines) + "\n")
    json.dump({"ref": f"{D}/wavs/hr_{REF_I:02d}.wav", "ref_text": segs[REF_I]["text"]}, open(D + "/ref.json", "w"))
    t0 = time.time()
    env = dict(os.environ, inp_text=D + "/hr.list", inp_wav_dir=D + "/wavs", exp_name="hr", opt_dir=EXP, i_part="0",
               all_parts="1", _CUDA_VISIBLE_DEVICES="0", bert_pretrained_dir=PM + "/chinese-roberta-wwm-ext-large",
               cnhubert_base_dir=PM + "/chinese-hubert-base", sv_path=PM + "/sv/pretrained_eres2netv2w24s4ep4.ckpt",
               pretrained_s2G=PM + "/v2Pro/s2Gv2ProPlus.pth", s2config_path="GPT_SoVITS/configs/s2v2ProPlus.json",
               hz="25hz", TEMP=R + "/TEMP")
    os.makedirs(EXP, exist_ok=True)
    if retrain or not os.path.exists(EXP + "/6-name2semantic.tsv"):
        _run("python -s GPT_SoVITS/prepare_datasets/1-get-text.py", "/tmp/p1.log", env)
        os.replace(EXP + "/2-name2text-0.txt", EXP + "/2-name2text.txt")
        _run("python -s GPT_SoVITS/prepare_datasets/2-get-hubert-wav32k.py", "/tmp/p2.log", env)
        _run("python -s GPT_SoVITS/prepare_datasets/2-get-sv.py", "/tmp/p2sv.log", env)
        _run("python -s GPT_SoVITS/prepare_datasets/3-get-semantic.py", "/tmp/p3.log", env)
        sem = open(EXP + "/6-name2semantic-0.tsv").read().strip("\n")
        open(EXP + "/6-name2semantic.tsv", "w").write("item_name\tsemantic_audio\n" + sem + "\n")
        os.remove(EXP + "/6-name2semantic-0.tsv")
    print(f"prepared in {time.time()-t0:.0f}s", flush=True)
    if retrain or not glob.glob(f"{VOL}/SoVITS_weights_{V}/hr_e*.pth"):
        c = json.load(open(R + "/GPT_SoVITS/configs/s2v2ProPlus.json"))
        c["train"].update(batch_size=4, epochs=S2_EPOCHS, text_low_lr_rate=0.4, pretrained_s2G=PM + "/v2Pro/s2Gv2ProPlus.pth",
                          pretrained_s2D=PM + "/v2Pro/s2Dv2ProPlus.pth", if_save_latest=True, if_save_every_weights=True,
                          save_every_epoch=S2_EPOCHS, gpu_numbers="0", grad_ckpt=False, lora_rank=32)
        c["model"]["version"] = V; c["data"]["exp_dir"] = c["s2_ckpt_dir"] = EXP
        c["save_weight_dir"] = f"SoVITS_weights_{V}"; c["name"] = "hr"; c["version"] = V
        os.makedirs(EXP + f"/logs_s2_{V}", exist_ok=True)
        json.dump(c, open(R + "/TEMP/tmp_s2.json", "w"))
        _run("python -s GPT_SoVITS/s2_train.py --config TEMP/tmp_s2.json", "/tmp/s2.log", env)
        vol.commit()
    print(f"SoVITS done at {time.time()-t0:.0f}s", flush=True)
    if retrain or not glob.glob(f"{VOL}/GPT_weights_{V}/hr-e*.ckpt"):
        c = yaml.safe_load(open(R + "/GPT_SoVITS/configs/s1longer-v2.yaml"))
        c["train"].update(batch_size=4, epochs=S1_EPOCHS, save_every_n_epoch=S1_EPOCHS, if_save_every_weights=True,
                          if_save_latest=True, if_dpo=False, half_weights_save_dir=f"GPT_weights_{V}", exp_name="hr")
        c["pretrained_s1"] = PM + "/s1v3.ckpt"
        c["train_semantic_path"] = EXP + "/6-name2semantic.tsv"; c["train_phoneme_path"] = EXP + "/2-name2text.txt"
        c["output_dir"] = EXP + f"/logs_s1_{V}"
        yaml.safe_dump(c, open(R + "/TEMP/tmp_s1.yaml", "w"))
        _run("python -s GPT_SoVITS/s1_train.py --config_file TEMP/tmp_s1.yaml", "/tmp/s1.log", env)
    vol.commit()
    out = {"sovits": sorted(os.listdir(f"{VOL}/SoVITS_weights_{V}")), "gpt": sorted(os.listdir(f"{VOL}/GPT_weights_{V}")),
           "minutes": round((time.time() - t0) / 60, 1)}
    print(out)
    return out


@app.local_entrypoint()
def train(retrain: bool = False):
    audio = (WORK / "v2_64k.ogg").read_bytes()
    segs = json.loads((WORK / "gsv_segments.json").read_text(encoding="utf-8"))
    print(train_remote.remote(audio, segs, retrain))


def _clone_key() -> str:
    try:
        for l in (HV / ".env").read_text(encoding="utf-8").splitlines():
            if l.startswith("CLONE_TTS_KEY="):
                return l.split("=", 1)[1].strip()
    except FileNotFoundError:
        pass
    return os.environ.get("CLONE_KEY", "")


@app.function(image=image, gpu="T4", volumes={VOL: vol}, timeout=86400, scaledown_window=900, max_containers=1,
              secrets=[modal.Secret.from_dict({"CLONE_KEY": _clone_key()})])
@modal.concurrent(max_inputs=8)
@modal.web_server(8000, startup_timeout=600)
def serve():
    import glob, yaml
    _link_dirs()
    sov = sorted(glob.glob(f"{VOL}/SoVITS_weights_{V}/hr_e*.pth"), key=os.path.getmtime)[-1]
    gpt = sorted(glob.glob(f"{VOL}/GPT_weights_{V}/hr-e*.ckpt"), key=os.path.getmtime)[-1]
    ref = json.load(open(D + "/ref.json"))
    yaml.safe_dump({"custom": {"bert_base_path": PM + "/chinese-roberta-wwm-ext-large", "cnhuhbert_base_path": PM + "/chinese-hubert-base",
                               "device": "cuda", "is_half": True, "t2s_weights_path": gpt, "version": V, "vits_weights_path": sov}},
                   open("/tmp/hr_infer.yaml", "w"))
    refs = [{"path": D + "/wavs/refB.wav", "text": "nearly two decades, and we have three offices, Islamabad, Lahore and Faisalabad.",
             "words": ["faisalabad", "lahore"]},
            {"path": D + "/wavs/refA.wav", "text": "Fine enough. So you are from Rawalpindi or Islamabad?", "words": ["rawalpindi", "islamabad"]}]
    env = dict(os.environ, GSV_REF=ref["ref"], GSV_REF_TEXT=ref["ref_text"], GSV_REFS=json.dumps(refs), GSV_STREAM="3",
               GSV_GPT_TRAINED=gpt, GSV_SOV_TRAINED=sov, GSV_ROOT=R, GSV_PY=sys.executable,
               GSV_GPT_BASE=PM + "/s1v3.ckpt", GSV_SOV_BASE=PM + "/v2Pro/s2Gv2ProPlus.pth")
    subprocess.Popen(f"exec python api_v2.py -a 127.0.0.1 -p 9880 -c /tmp/hr_infer.yaml > /tmp/api.log 2>&1",
                     shell=True, cwd=R, env=env)
    for _ in range(300):   # the adapter is only useful once the model server answers
        try:
            import urllib.request
            urllib.request.urlopen("http://127.0.0.1:9880/docs", timeout=2); break
        except Exception:
            time.sleep(1)
    subprocess.Popen("exec python -m uvicorn gsv_adapter:app --host 0.0.0.0 --port 8000 > /tmp/adapter.log 2>&1",
                     shell=True, cwd="/opt/tools", env=env)


# ---------------------------------------------------------------------------------------------------------------
# Sweep: train more variants, then MEASURE each one instead of guessing.
#   similarity: cosine of a speaker-verification model (microsoft/wavlm-base-plus-sv, not the model's own
#               speaker encoder) to the centre of the real HR clips; the real clips' own score is the ceiling.
#   clarity:    word error rate of Whisper large-v3-turbo on what the voice said.
# ---------------------------------------------------------------------------------------------------------------
eval_image = image.pip_install("jiwer", "num2words")

SENTS = [
    "Hello Ali! This is Aims Technologies HR calling. You applied for Business Sales Executive. Do you have two minutes to talk?",
    "The basic salary is forty thousand rupees per month, plus commission.",
    "Our office timings are three P M to eleven P M, Monday to Saturday.",
    "Your interview is booked for Saturday, December twenty sixth at five P M.",
    "Our office is on Main Chen One Road, Regent Mall, first floor, in Faisalabad.",
    "We have three offices, in Islamabad, Lahore and Faisalabad.",
    "So are you from Rawalpindi or Islamabad?",
    "No problem. I will have our HR team call you back. Thank you, goodbye!",
]


def _train_variant(kind, name, epochs, save_every):
    """Fresh fine-tune from the base model in its own folder (the default folder would resume the old run)."""
    import shutil, yaml
    exp = f"{VOL}/logs/{name}"
    if not os.path.exists(exp):
        shutil.copytree(EXP, exp, ignore=shutil.ignore_patterns("logs_*", "*.log", "eval"))
    env = dict(os.environ, hz="25hz", _CUDA_VISIBLE_DEVICES="0", TEMP=R + "/TEMP")
    if kind == "sovits":
        c = json.load(open(R + "/GPT_SoVITS/configs/s2v2ProPlus.json"))
        c["train"].update(batch_size=4, epochs=epochs, text_low_lr_rate=0.4, pretrained_s2G=PM + "/v2Pro/s2Gv2ProPlus.pth",
                          pretrained_s2D=PM + "/v2Pro/s2Dv2ProPlus.pth", if_save_latest=True, if_save_every_weights=True,
                          save_every_epoch=save_every, gpu_numbers="0", grad_ckpt=False, lora_rank=32)
        c["model"]["version"] = V; c["data"]["exp_dir"] = c["s2_ckpt_dir"] = exp
        c["save_weight_dir"] = f"SoVITS_weights_{V}"; c["name"] = name; c["version"] = V
        os.makedirs(exp + f"/logs_s2_{V}", exist_ok=True)
        cfg = f"{R}/TEMP/s2_{name}.json"; json.dump(c, open(cfg, "w"))
        _run(f"python -s GPT_SoVITS/s2_train.py --config {cfg}", f"/tmp/s2_{name}.log", env)
    else:
        c = yaml.safe_load(open(R + "/GPT_SoVITS/configs/s1longer-v2.yaml"))
        c["train"].update(batch_size=4, epochs=epochs, save_every_n_epoch=save_every, if_save_every_weights=True,
                          if_save_latest=True, if_dpo=False, half_weights_save_dir=f"GPT_weights_{V}", exp_name=name)
        c["pretrained_s1"] = PM + "/s1v3.ckpt"
        c["train_semantic_path"] = exp + "/6-name2semantic.tsv"; c["train_phoneme_path"] = exp + "/2-name2text.txt"
        c["output_dir"] = exp + f"/logs_s1_{V}"
        cfg = f"{R}/TEMP/s1_{name}.yaml"; yaml.safe_dump(c, open(cfg, "w"))
        _run(f"python -s GPT_SoVITS/s1_train.py --config_file {cfg}", f"/tmp/s1_{name}.log", env)
    vol.commit()


@app.function(image=eval_image, gpu="T4", volumes={VOL: vol}, timeout=3 * 3600)
def sweep_remote(train_more: bool = True):
    import glob, io, re, urllib.parse, urllib.request
    import numpy as np, torch, soundfile as sf, jiwer
    from num2words import num2words
    _link_dirs()
    if train_more:
        if not glob.glob(f"{VOL}/SoVITS_weights_{V}/hrs_e*.pth"):
            _train_variant("sovits", "hrs", 32, 4)
        if not glob.glob(f"{VOL}/GPT_weights_{V}/hrg-e*.ckpt"):
            _train_variant("gpt", "hrg", 30, 5)
    sovs = sorted(glob.glob(f"{VOL}/SoVITS_weights_{V}/hr*.pth"))
    gpts = sorted(glob.glob(f"{VOL}/GPT_weights_{V}/hr*.ckpt")) + [PM + "/s1v3.ckpt"]
    ref = json.load(open(D + "/ref.json"))
    real = sorted(glob.glob(D + "/wavs/hr_*.wav"))
    aux = [w for w in real if w != ref["ref"]][:4]
    city_refs = [(D + "/wavs/refB.wav", "nearly two decades, and we have three offices, Islamabad, Lahore and Faisalabad.", ["faisalabad", "lahore"]),
                 (D + "/wavs/refA.wav", "Fine enough. So you are from Rawalpindi or Islamabad?", ["rawalpindi", "islamabad"])]
    yaml_txt = ("custom:\n  bert_base_path: {b}\n  cnhuhbert_base_path: {h}\n  device: cuda\n  is_half: true\n"
                "  t2s_weights_path: {g}\n  version: {v}\n  vits_weights_path: {s}\n").format(
        b=PM + "/chinese-roberta-wwm-ext-large", h=PM + "/chinese-hubert-base", g=gpts[0], v=V, s=sovs[0])
    open("/tmp/eval.yaml", "w").write(yaml_txt)
    api = subprocess.Popen("exec python api_v2.py -a 127.0.0.1 -p 9880 -c /tmp/eval.yaml > /tmp/api.log 2>&1", shell=True, cwd=R)
    for _ in range(300):
        try:
            urllib.request.urlopen("http://127.0.0.1:9880/docs", timeout=2); break
        except Exception:
            time.sleep(1)

    # judges
    from transformers import AutoFeatureExtractor, WavLMForXVector, pipeline
    fe = AutoFeatureExtractor.from_pretrained("microsoft/wavlm-base-plus-sv")
    sv = WavLMForXVector.from_pretrained("microsoft/wavlm-base-plus-sv").cuda().eval()
    asr = pipeline("automatic-speech-recognition", model="openai/whisper-large-v3-turbo", torch_dtype=torch.float16, device="cuda:0")

    def load16(x):
        import torchaudio
        if isinstance(x, (bytes, bytearray)):
            a, sr = sf.read(io.BytesIO(x), dtype="float32")
        else:
            a, sr = sf.read(x, dtype="float32")
        if a.ndim > 1: a = a.mean(1)
        return torchaudio.functional.resample(torch.from_numpy(a), sr, 16000).numpy()

    def emb(a16):
        inp = fe(a16, sampling_rate=16000, return_tensors="pt").to("cuda")
        with torch.no_grad():
            e = sv(**inp).embeddings[0]
        return torch.nn.functional.normalize(e, dim=-1).cpu().numpy()

    real_e = np.stack([emb(load16(w)) for w in real])
    centre = real_e.mean(0); centre /= np.linalg.norm(centre)
    ceiling = float(np.mean([np.dot(real_e[i], (lambda c: c / np.linalg.norm(c))(np.delete(real_e, i, 0).mean(0))) for i in range(len(real))]))

    def norm(t):
        t = t.lower().replace("p.m.", "pm").replace("a.m.", "am")
        t = re.sub(r"\d+", lambda m: " " + num2words(int(m.group(0))) + " ", t)
        t = re.sub(r"[^a-z ]+", " ", t.replace("-", " "))
        t = re.sub(r"\bp m\b", "pm", t)
        return re.sub(r"\s+", " ", t).strip()

    cur = {"gpt": None, "sov": None}
    def setw(gpt, sov):
        if cur["gpt"] != gpt:
            urllib.request.urlopen("http://127.0.0.1:9880/set_gpt_weights?weights_path=" + urllib.parse.quote(gpt), timeout=300); cur["gpt"] = gpt
        if cur["sov"] != sov:
            urllib.request.urlopen("http://127.0.0.1:9880/set_sovits_weights?weights_path=" + urllib.parse.quote(sov), timeout=300); cur["sov"] = sov

    def gen(text, use_aux, temp=0.6, top_k=5):
        rp, rt = ref["ref"], ref["ref_text"]
        for p, t, words in city_refs:
            if any(w in text.lower() for w in words): rp, rt = p, t
        body = {"text": text, "text_lang": "en", "ref_audio_path": rp, "prompt_text": rt, "prompt_lang": "en",
                "aux_ref_audio_paths": aux if use_aux else [], "top_k": top_k, "top_p": 1, "temperature": temp,
                "repetition_penalty": 1.35, "seed": 42, "text_split_method": "cut5", "batch_size": 1, "media_type": "wav",
                "streaming_mode": False, "parallel_infer": False, "speed_factor": 1.0}
        req = urllib.request.Request("http://127.0.0.1:9880/tts", data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
        return urllib.request.urlopen(req, timeout=300).read()

    out_dir = f"{VOL}/eval"; os.makedirs(out_dir, exist_ok=True)
    def score(gpt, sov, use_aux, tag):
        setw(gpt, sov)
        sims, refs_t, hyps = [], [], []
        for i, s in enumerate(SENTS):
            wav = gen(s, use_aux)
            open(f"{out_dir}/{tag}_{i}.wav", "wb").write(wav)
            a16 = load16(wav)
            sims.append(float(np.dot(emb(a16), centre)))
            hyps.append(norm(asr({"raw": a16, "sampling_rate": 16000}, generate_kwargs={"language": "en"})["text"]))
            refs_t.append(norm(s))
        r = {"tag": tag, "gpt": os.path.basename(gpt), "sovits": os.path.basename(sov), "aux": use_aux,
             "sim": round(float(np.mean(sims)), 4), "wer": round(float(jiwer.wer(refs_t, hyps)), 4), "hyps": hyps}
        print(r["tag"], r["gpt"], r["sovits"], "aux" if use_aux else "-", "sim", r["sim"], "wer", r["wer"], flush=True)
        return r

    results = []
    g_main = [g for g in gpts if os.path.basename(g).startswith("hr-e")]
    g0 = g_main[0] if g_main else gpts[0]
    # stage 1: every SoVITS, with and without extra reference clips, on the first trained GPT
    for k, sov in enumerate(sovs):
        for use_aux in (False, True):
            results.append(score(g0, sov, use_aux, f"s{k}{'a' if use_aux else ''}"))
    ok = [r for r in results if r["wer"] <= min(x["wer"] for x in results) + 0.06]
    best = max(ok, key=lambda r: r["sim"])
    sov_best = [s for s in sovs if os.path.basename(s) == best["sovits"]][0]
    # stage 2: every GPT with the best SoVITS
    for k, g in enumerate(gpts):
        if g == g0: continue
        results.append(score(g, sov_best, best["aux"], f"g{k}"))
    ok = [r for r in results if r["wer"] <= min(x["wer"] for x in results) + 0.06]
    best = max(ok, key=lambda r: r["sim"])
    summary = {"ceiling_real_clips": round(ceiling, 4), "best": best, "results": results}
    json.dump(summary, open(f"{out_dir}/summary.json", "w"), indent=1)
    vol.commit()
    api.kill()
    return summary


@app.local_entrypoint()
def sweep(train_more: bool = True):
    s = sweep_remote.remote(train_more)
    print("\nCEILING (real HR clips vs each other):", s["ceiling_real_clips"])
    for r in sorted(s["results"], key=lambda r: -r["sim"]):
        print(f"{r['tag']:5} sim {r['sim']:.4f}  wer {r['wer']:.3f}  {r['gpt']:22} {r['sovits']:22} {'aux' if r['aux'] else ''}")
    print("BEST:", {k: v for k, v in s["best"].items() if k != "hyps"})
