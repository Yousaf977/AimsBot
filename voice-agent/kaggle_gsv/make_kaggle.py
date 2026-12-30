"""Build the two private Kaggle kernels (free T4 GPU) for the HR cloned voice.

    python make_kaggle.py <kaggle-username>
    kaggle kernels push -p train      # trains + measures every version, ~1 h; output = best weights + samples
    kaggle kernels push -p serve      # serves the best version for up to ~8.5 h and prints the public addresses

Everything (recording, transcripts, adapter, key) is embedded in the private kernel code: nothing is uploaded
as a dataset. Work folders are under /tmp so only the results land in the kernel output."""
import base64, json, pathlib, sys

HERE = pathlib.Path(__file__).resolve().parent
HV = HERE.parent
WORK = HV.parent / "work"
user = sys.argv[1]
key = [l.split("=", 1)[1].strip() for l in (HV / ".env").read_text(encoding="utf-8").splitlines()
       if l.startswith("CLONE_TTS_KEY=")][0]
b64 = lambda p: base64.b64encode(pathlib.Path(p).read_bytes()).decode()
install = (HERE / "_install_block.py").read_text(encoding="utf-8")

HEAD = r'''import base64, glob, json, os, re, shutil, signal, socket, subprocess, sys, time, urllib.request
os.environ["CUDA_VISIBLE_DEVICES"] = "0"
W = "/tmp/gsv"; R = W + "/GPT-SoVITS"; PY = W + "/env/bin/python"; OUT = "/kaggle/working"; V = "v2ProPlus"
os.makedirs(W, exist_ok=True)
T0 = time.time()
'''

TRAIN = r'''
step("4/8 Preparing the HR recording...")
D = W + "/data"; os.makedirs(D + "/wavs", exist_ok=True)
open(D + "/hr.ogg", "wb").write(base64.b64decode(AUDIO))
lines = []
for i, s in enumerate(SEGS):
    name = f"hr_{i:02d}.wav"
    subprocess.run(f"ffmpeg -v error -y -ss {s['start']} -to {s['end']} -i {D}/hr.ogg -ac 1 -ar 32000 {D}/wavs/{name}", shell=True, check=True)
    lines.append(f"{name}|hr|en|{s['text']}")
for name, a, b in [("refA", 20.62, 23.95), ("refB", 73.05, 79.55)]:   # clips where she says the city names
    subprocess.run(f"ffmpeg -v error -y -ss {a} -to {b} -i {D}/hr.ogg -ac 1 -ar 32000 {D}/wavs/{name}.wav", shell=True, check=True)
open(D + "/hr.list", "w", encoding="utf-8").write("\n".join(lines) + "\n")
json.dump({"ref": f"{D}/wavs/hr_{REF_I:02d}.wav", "ref_text": SEGS[REF_I]["text"]}, open(D + "/ref.json", "w"))

step("5/8 Reading the recording...")
EXP = R + "/logs/hr"
env = dict(os.environ, version=V, is_half="True", inp_text=D + "/hr.list", inp_wav_dir=D + "/wavs", exp_name="hr",
           opt_dir=EXP, i_part="0", all_parts="1", _CUDA_VISIBLE_DEVICES="0",
           bert_pretrained_dir=PM + "/chinese-roberta-wwm-ext-large", cnhubert_base_dir=PM + "/chinese-hubert-base",
           sv_path=PM + "/sv/pretrained_eres2netv2w24s4ep4.ckpt", pretrained_s2G=PM + "/v2Pro/s2Gv2ProPlus.pth",
           s2config_path="GPT_SoVITS/configs/s2v2ProPlus.json", hz="25hz", TEMP=R + "/TEMP", MPLBACKEND="Agg",
           PYTHONPATH=R + ":" + R + "/GPT_SoVITS")
os.makedirs(EXP, exist_ok=True); os.makedirs(R + "/TEMP", exist_ok=True)
run(f"{PY} -s GPT_SoVITS/prepare_datasets/1-get-text.py", W + "/p1.log", env)
os.replace(EXP + "/2-name2text-0.txt", EXP + "/2-name2text.txt")
run(f"{PY} -s GPT_SoVITS/prepare_datasets/2-get-hubert-wav32k.py", W + "/p2.log", env)
run(f"{PY} -s GPT_SoVITS/prepare_datasets/2-get-sv.py", W + "/p2sv.log", env)
run(f"{PY} -s GPT_SoVITS/prepare_datasets/3-get-semantic.py", W + "/p3.log", env)
sem = open(EXP + "/6-name2semantic-0.tsv").read().strip("\n")
open(EXP + "/6-name2semantic.tsv", "w").write("item_name\tsemantic_audio\n" + sem + "\n")
os.remove(EXP + "/6-name2semantic-0.tsv")

import yaml
def train(kind, name, epochs, save_every):
    """Fresh fine-tune from the base model, each version in its own folder."""
    exp = f"{R}/logs/{name}"
    if not os.path.exists(exp):
        shutil.copytree(EXP, exp, ignore=shutil.ignore_patterns("logs_*", "*.log", "eval"))
    if kind == "sovits":
        c = json.load(open(R + "/GPT_SoVITS/configs/s2v2ProPlus.json"))
        c["train"].update(batch_size=4, epochs=epochs, text_low_lr_rate=0.4, pretrained_s2G=PM + "/v2Pro/s2Gv2ProPlus.pth",
                          pretrained_s2D=PM + "/v2Pro/s2Dv2ProPlus.pth", if_save_latest=True, if_save_every_weights=True,
                          save_every_epoch=save_every, gpu_numbers="0", grad_ckpt=False, lora_rank=32)
        c["model"]["version"] = V; c["data"]["exp_dir"] = c["s2_ckpt_dir"] = exp
        c["save_weight_dir"] = f"SoVITS_weights_{V}"; c["name"] = name; c["version"] = V
        os.makedirs(R + f"/SoVITS_weights_{V}", exist_ok=True); os.makedirs(exp + f"/logs_s2_{V}", exist_ok=True)
        cfg = f"{R}/TEMP/s2_{name}.json"; json.dump(c, open(cfg, "w"))
        run(f"{PY} -s GPT_SoVITS/s2_train.py --config {cfg}", f"{W}/s2_{name}.log", env)
    else:
        c = yaml.safe_load(open(R + "/GPT_SoVITS/configs/s1longer-v2.yaml"))
        c["train"].update(batch_size=4, epochs=epochs, save_every_n_epoch=save_every, if_save_every_weights=True,
                          if_save_latest=True, if_dpo=False, half_weights_save_dir=f"GPT_weights_{V}", exp_name=name)
        c["pretrained_s1"] = PM + "/s1v3.ckpt"
        c["train_semantic_path"] = exp + "/6-name2semantic.tsv"; c["train_phoneme_path"] = exp + "/2-name2text.txt"
        c["output_dir"] = exp + f"/logs_s1_{V}"
        os.makedirs(R + f"/GPT_weights_{V}", exist_ok=True)
        cfg = f"{R}/TEMP/s1_{name}.yaml"; yaml.safe_dump(c, open(cfg, "w"))
        run(f"{PY} -s GPT_SoVITS/s1_train.py --config_file {cfg}", f"{W}/s1_{name}.log", env)

step("6/8 Training: the version that sounded closest before (12 / 15 rounds)...")
train("sovits", "hr", 12, 12); train("gpt", "hr", 15, 15)
step("7/8 Training more versions to compare (voice colour 4..32 rounds, speaking style 5..30 rounds)...")
train("sovits", "hrs", 32, 4); train("gpt", "hrg", 30, 5)
print("   versions:", sorted(os.listdir(R + f"/SoVITS_weights_{V}")), sorted(os.listdir(R + f"/GPT_weights_{V}")))

step("8/8 Measuring every version (voice similarity + clear words)...")
run(f"{PY} -m pip -q install jiwer num2words || uv pip install -q --python {PY} jiwer num2words", W + "/evaldeps.log", cwd=W)
open(W + "/eval_voices.py", "wb").write(base64.b64decode(EVAL))
run(f"{PY} {W}/eval_voices.py", W + "/eval.log", dict(env, GSV_ROOT=R, GSV_DATA=D, GSV_OUT=OUT), cwd=R, show=6000)

summary = json.load(open(OUT + "/summary.json")); best = summary["best"]
os.makedirs(OUT + "/weights", exist_ok=True)
for sub in (f"SoVITS_weights_{V}", f"GPT_weights_{V}"):   # the best version and the old one (C)
    for f in os.listdir(R + "/" + sub):
        if f in (best["sovits"], best["gpt"]) or f.startswith(("hr_e12_", "hr-e15")):
            shutil.copy(f"{R}/{sub}/{f}", OUT + "/weights/")
shutil.copytree(D + "/wavs", OUT + "/data/wavs", dirs_exist_ok=True)
for f in ("hr.list", "ref.json"): shutil.copy(f"{D}/{f}", OUT + "/data/")
# keep only the samples of the best version and the old one (C) so the output stays small
for f in glob.glob(OUT + "/eval_wavs/*.wav"):
    if not os.path.basename(f).startswith((best["tag"] + "_", "s0_")): os.remove(f)
json.dump({"gpt": best["gpt"], "sovits": best["sovits"], "aux": best["aux"], "aux_paths": summary["aux_paths"]}, open(OUT + "/best.json", "w"))
print(f"\nDONE in {(time.time()-T0)/60:.0f} min. Best: {best['tag']} sim {best['sim']} wer {best['wer']} (ceiling {summary['ceiling_real_clips']})")
'''

SERVE = r'''
step("4/5 Loading the trained HR voice...")
src = os.path.dirname(glob.glob("/kaggle/input/**/best.json", recursive=True)[0])
best = json.load(open(src + "/best.json"))
D = W + "/data"; shutil.copytree(src + "/data", D, dirs_exist_ok=True)
for sub, ext in ((f"SoVITS_weights_{V}", ".pth"), (f"GPT_weights_{V}", ".ckpt")):
    os.makedirs(R + "/" + sub, exist_ok=True)
    for f in glob.glob(src + "/weights/*" + ext): shutil.copy(f, R + "/" + sub + "/")
# The speaking part trained on only 76 s of speech garbled short sentences (4/12 right, base 11/12, 2026-12-28).
# Her voice colour comes from the trained SoVITS part, which stays.
best["gpt"] = "s1v3.ckpt"
SOV = R + f"/SoVITS_weights_{V}/" + best["sovits"]
GPT = (R + f"/GPT_weights_{V}/" + best["gpt"]) if best["gpt"] != "s1v3.ckpt" else PM + "/s1v3.ckpt"
ref = json.load(open(D + "/ref.json"))
fix = lambda p: D + "/wavs/" + os.path.basename(p)      # paths were recorded in the training session
REF = fix(ref["ref"]); AUXP = [fix(p) for p in best["aux_paths"]] if best["aux"] else []
hot = R + "/GPT_SoVITS/text/engdict-hot.rep"
if "FAISALABAD" not in open(hot).read(): open(hot, "a").write("\nFAISALABAD F AY1 S AH0 L AA0 B AA2 D\n")
import yaml
yaml.safe_dump({"custom": {"bert_base_path": PM + "/chinese-roberta-wwm-ext-large", "cnhuhbert_base_path": PM + "/chinese-hubert-base",
                           "device": "cuda", "is_half": True, "t2s_weights_path": GPT, "version": V, "vits_weights_path": SOV}},
               open(W + "/hr_infer.yaml", "w"))
open(W + "/gsv_adapter.py", "wb").write(base64.b64decode(ADAPTER))
REFS = [{"path": D + "/wavs/refB.wav", "text": "nearly two decades, and we have three offices, Islamabad, Lahore and Faisalabad.", "words": ["faisalabad", "lahore"]},
        {"path": D + "/wavs/refA.wav", "text": "Fine enough. So you are from Rawalpindi or Islamabad?", "words": ["rawalpindi", "islamabad"]}]
env = dict(os.environ, version=V, is_half="True", MPLBACKEND="Agg", PYTHONPATH=R + ":" + R + "/GPT_SoVITS", CLONE_KEY=KEY,
           GSV_REF=REF, GSV_REF_TEXT=ref["ref_text"], GSV_REFS=json.dumps(REFS), GSV_AUX=json.dumps(AUXP), GSV_STREAM="3",
           GSV_GPT_TRAINED=GPT, GSV_SOV_TRAINED=SOV, GSV_ROOT=R, GSV_PY=PY,
           GSV_GPT_BASE=PM + "/s1v3.ckpt", GSV_SOV_BASE=PM + "/v2Pro/s2Gv2ProPlus.pth")
api = subprocess.Popen(f"exec {PY} api_v2.py -a 127.0.0.1 -p 9880 -c {W}/hr_infer.yaml > {W}/api.log 2>&1", shell=True, cwd=R, env=env)
ada = subprocess.Popen(f"exec {PY} -m uvicorn gsv_adapter:app --host 127.0.0.1 --port 8000 > {W}/adapter.log 2>&1", shell=True, cwd=W, env=env)
t1 = time.time()
while True:
    time.sleep(3)
    try:
        urllib.request.urlopen("http://127.0.0.1:9880/docs", timeout=3); urllib.request.urlopen("http://127.0.0.1:8000/health", timeout=3); break
    except Exception: pass
    if api.poll() is not None or ada.poll() is not None or time.time() - t1 > 600:
        print(open(W + "/api.log").read()[-3000:], open(W + "/adapter.log").read()[-1500:]); raise SystemExit("Server failed")
print("   voice:", best, flush=True)

step("5/5 Opening public addresses...")
subprocess.run("which node >/dev/null 2>&1 || (curl -fsSL https://deb.nodesource.com/setup_20.x | bash - >/dev/null 2>&1 && apt-get install -y -q nodejs >/dev/null 2>&1)", shell=True)
subprocess.Popen(f"nohup npx -y localtunnel --port 8000 --subdomain {SUB} > {W}/lt.log 2>&1 &", shell=True, cwd=W)
subprocess.Popen(f"nohup ssh -T -p 443 -o StrictHostKeyChecking=no -o ServerAliveInterval=30 -R0:127.0.0.1:8000 a.pinggy.io > {W}/pinggy.log 2>&1 &", shell=True, cwd=W)
subprocess.run(f"wget -q https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -O {W}/cloudflared && chmod +x {W}/cloudflared", shell=True)
subprocess.Popen(f"nohup {W}/cloudflared tunnel --no-autoupdate --url http://127.0.0.1:8000 > {W}/cf.log 2>&1 &", shell=True, cwd=W)
seen = set()
while time.time() - T0 < 8.5 * 3600:          # Kaggle stops GPU sessions after ~9 h
    for log, pat in (("lt.log", r"https://[a-z0-9-]+\.loca\.lt"), ("pinggy.log", r"https://[a-z0-9.-]+\.pinggy[a-z.-]*\.(link|net|online)"),
                     ("cf.log", r"https://[a-z0-9-]+\.trycloudflare\.com")):
        try:
            m = re.search(pat, open(f"{W}/{log}").read())
            if m and m.group(0) not in seen:
                seen.add(m.group(0)); print("URL", log.split(".")[0].upper(), m.group(0), flush=True)
        except Exception: pass
    if api.poll() is not None or ada.poll() is not None:
        print(open(W + "/api.log").read()[-2000:]); raise SystemExit("server stopped")
    time.sleep(30)
print("time limit reached, stopping", flush=True)
'''

audio = b64(WORK / "v2_64k.ogg")
segs = json.loads((WORK / "gsv_segments.json").read_text(encoding="utf-8"))
data = f'AUDIO = "{audio}"\nSEGS = {json.dumps(segs, ensure_ascii=False)}\nREF_I = 5\nEVAL = "{b64(HERE / "eval_voices.py")}"\n'
common = HEAD + install
for name, body, extra, meta_extra in (
        ("train", TRAIN, data, {}),
        ("serve", SERVE, f'ADAPTER = "{b64(HV / "colab" / "gsv_adapter.py")}"\nKEY = "{key}"\nSUB = "aims-hr-{key[:8].lower()}"\n',
         {"kernel_sources": [f"{user}/aims-hr-voice-train"]})):
    d = HERE / name; d.mkdir(exist_ok=True)
    (d / "script.py").write_text(extra + common + body, encoding="utf-8", newline="\n")
    meta = {"id": f"{user}/aims-hr-voice-{name}", "title": f"aims-hr-voice-{name}", "code_file": "script.py",
            "language": "python", "kernel_type": "script", "is_private": True, "enable_gpu": True, "enable_tpu": False,
            "enable_internet": True, "machine_shape": "NvidiaTeslaT4", "dataset_sources": [], "competition_sources": [],
            "kernel_sources": [], "model_sources": []}
    meta.update(meta_extra)
    (d / "kernel-metadata.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
    print(d, (d / "script.py").stat().st_size)
