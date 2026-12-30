"""Measure every trained voice version instead of guessing which is best (runs inside the GPT-SoVITS env).

similarity: cosine of microsoft/wavlm-base-plus-sv embeddings to the centre of the real HR clips. This judge is
            NOT the model's own speaker encoder, so the model cannot simply learn to please it. The real clips
            scored against each other give the ceiling.
clarity:    word error rate of Whisper large-v3-turbo on what the voice said.
Pick: among versions whose WER is within 0.06 of the best WER, the one with the highest similarity.
Env: GSV_ROOT, GSV_DATA, GSV_OUT."""
import glob, io, json, os, re, subprocess, sys, time, urllib.parse, urllib.request

import numpy as np, soundfile as sf, torch, torchaudio, jiwer
from num2words import num2words

R = os.environ["GSV_ROOT"]; D = os.environ["GSV_DATA"]; OUT = os.environ["GSV_OUT"]; V = "v2ProPlus"
PM = R + "/GPT_SoVITS/pretrained_models"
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
CITY_REFS = [(D + "/wavs/refB.wav", "nearly two decades, and we have three offices, Islamabad, Lahore and Faisalabad.", ["faisalabad", "lahore"]),
             (D + "/wavs/refA.wav", "Fine enough. So you are from Rawalpindi or Islamabad?", ["rawalpindi", "islamabad"])]

sovs = sorted(glob.glob(f"{R}/SoVITS_weights_{V}/hr*.pth"))
gpts = sorted(glob.glob(f"{R}/GPT_weights_{V}/hr*.ckpt")) + [PM + "/s1v3.ckpt"]
ref = json.load(open(D + "/ref.json"))
real = sorted(glob.glob(D + "/wavs/hr_*.wav"))
aux = [w for w in real if w != ref["ref"]][:4]
print("versions:", [os.path.basename(s) for s in sovs], [os.path.basename(g) for g in gpts], flush=True)

open("/tmp/eval.yaml", "w").write(
    f"custom:\n  bert_base_path: {PM}/chinese-roberta-wwm-ext-large\n  cnhuhbert_base_path: {PM}/chinese-hubert-base\n"
    f"  device: cuda\n  is_half: true\n  t2s_weights_path: {gpts[0]}\n  version: {V}\n  vits_weights_path: {sovs[0]}\n")
api = subprocess.Popen(f"exec {sys.executable} api_v2.py -a 127.0.0.1 -p 9880 -c /tmp/eval.yaml > /tmp/eval_api.log 2>&1", shell=True, cwd=R)
for _ in range(400):
    try:
        urllib.request.urlopen("http://127.0.0.1:9880/docs", timeout=2); break
    except Exception:
        if api.poll() is not None:
            print(open("/tmp/eval_api.log").read()[-3000:]); raise SystemExit("model server failed")
        time.sleep(1)

from transformers import AutoFeatureExtractor, WavLMForXVector, pipeline
fe = AutoFeatureExtractor.from_pretrained("microsoft/wavlm-base-plus-sv")
sv = WavLMForXVector.from_pretrained("microsoft/wavlm-base-plus-sv").cuda().eval()
asr = pipeline("automatic-speech-recognition", model="openai/whisper-large-v3-turbo", torch_dtype=torch.float16, device="cuda:0")


def load16(x):
    a, sr = sf.read(io.BytesIO(x) if isinstance(x, (bytes, bytearray)) else x, dtype="float32")
    if a.ndim > 1:
        a = a.mean(1)
    return torchaudio.functional.resample(torch.from_numpy(a), sr, 16000).numpy()


def emb(a16):
    inp = fe(a16, sampling_rate=16000, return_tensors="pt").to("cuda")
    with torch.no_grad():
        e = sv(**inp).embeddings[0]
    return torch.nn.functional.normalize(e, dim=-1).cpu().numpy()


def unit(v):
    return v / np.linalg.norm(v)


real_e = np.stack([emb(load16(w)) for w in real])
centre = unit(real_e.mean(0))
ceiling = float(np.mean([np.dot(real_e[i], unit(np.delete(real_e, i, 0).mean(0))) for i in range(len(real))]))
print("ceiling (real clips vs the others):", round(ceiling, 4), flush=True)


def norm(t):
    t = t.lower().replace("p.m.", "pm").replace("a.m.", "am")
    t = re.sub(r"\d+", lambda m: " " + num2words(int(m.group(0))) + " ", t)
    t = re.sub(r"[^a-z ]+", " ", t.replace("-", " "))
    t = re.sub(r"\bp m\b", "pm", t)
    return re.sub(r"\s+", " ", t).strip()


cur = {"gpt": None, "sov": None}


def setw(gpt, sov):
    if cur["gpt"] != gpt:
        urllib.request.urlopen("http://127.0.0.1:9880/set_gpt_weights?weights_path=" + urllib.parse.quote(gpt), timeout=600); cur["gpt"] = gpt
    if cur["sov"] != sov:
        urllib.request.urlopen("http://127.0.0.1:9880/set_sovits_weights?weights_path=" + urllib.parse.quote(sov), timeout=600); cur["sov"] = sov


def gen(text, use_aux):
    rp, rt = ref["ref"], ref["ref_text"]
    for p, t, words in CITY_REFS:
        if any(w in text.lower() for w in words):
            rp, rt = p, t
    body = {"text": text, "text_lang": "en", "ref_audio_path": rp, "prompt_text": rt, "prompt_lang": "en",
            "aux_ref_audio_paths": aux if use_aux else [], "top_k": 5, "top_p": 1, "temperature": 0.6,
            "repetition_penalty": 1.35, "seed": 42, "text_split_method": "cut5", "batch_size": 1, "media_type": "wav",
            "streaming_mode": False, "parallel_infer": False, "speed_factor": 1.0}
    req = urllib.request.Request("http://127.0.0.1:9880/tts", data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    return urllib.request.urlopen(req, timeout=600).read()


wav_dir = OUT + "/eval_wavs"; os.makedirs(wav_dir, exist_ok=True)


def score(gpt, sov, use_aux, tag):
    setw(gpt, sov)
    sims, refs_t, hyps = [], [], []
    for i, s in enumerate(SENTS):
        try:
            wav = gen(s, use_aux)
        except Exception as e:  # noqa: BLE001
            print("  gen failed", tag, i, repr(e)[:120], flush=True); wav = None
        if not wav:
            sims.append(0.0); refs_t.append(norm(s)); hyps.append(""); continue
        open(f"{wav_dir}/{tag}_{i}.wav", "wb").write(wav)
        a16 = load16(wav)
        sims.append(float(np.dot(emb(a16), centre)))
        hyps.append(norm(asr({"raw": a16, "sampling_rate": 16000}, generate_kwargs={"language": "en"})["text"]))
        refs_t.append(norm(s))
    r = {"tag": tag, "gpt": os.path.basename(gpt), "sovits": os.path.basename(sov), "aux": use_aux,
         "sim": round(float(np.mean(sims)), 4), "wer": round(float(jiwer.wer(refs_t, hyps)), 4), "hyps": hyps}
    print(f"{tag:5} sim {r['sim']:.4f} wer {r['wer']:.3f} {r['gpt']} {r['sovits']} {'aux' if use_aux else ''}", flush=True)
    return r


def pick(rs):
    ok = [r for r in rs if r["wer"] <= min(x["wer"] for x in rs) + 0.06]
    return max(ok, key=lambda r: r["sim"])


results = []
g_main = [g for g in gpts if os.path.basename(g).startswith("hr-e")]
g0 = g_main[0] if g_main else gpts[0]
for k, sov in enumerate(sovs):                       # stage 1: every voice-colour model, with/without extra clips
    for use_aux in (False, True):
        results.append(score(g0, sov, use_aux, f"s{k}{'a' if use_aux else ''}"))
best = pick(results)
sov_best = [s for s in sovs if os.path.basename(s) == best["sovits"]][0]
for k, g in enumerate(gpts):                         # stage 2: every speaking-style model with the best colour
    if g != g0:
        results.append(score(g, sov_best, best["aux"], f"g{k}"))
best = pick(results)
summary = {"ceiling_real_clips": round(ceiling, 4), "best": best, "aux_paths": aux, "results": results}
json.dump(summary, open(OUT + "/summary.json", "w"), indent=1)
print("BEST:", {k: v for k, v in best.items() if k != "hyps"}, flush=True)
api.kill()
