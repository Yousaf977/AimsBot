"""Same API as clone_server_cb.py (/health, /tts with X-Clone-Key -> audio/L16 stream), backed by a
fine-tuned GPT-SoVITS model served by api_v2.py on port 9880."""
import os, re
import httpx
from fastapi import FastAPI, Header, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

KEY = os.environ.get("CLONE_KEY", "")
API = "http://127.0.0.1:9880"
REF = os.environ["GSV_REF"]; REF_TEXT = os.environ["GSV_REF_TEXT"]
# Extra references: a sentence that names one of these words is spoken with the clip in which the HR person
# herself says that word, so the model copies her pronunciation (it learned rare names poorly from 76 s).
import json as _json
REFS = _json.loads(os.environ.get("GSV_REFS", "[]"))  # [{"path":..., "text":..., "words":[...]}]


def pick_ref(text: str) -> tuple[str, str]:
    low = text.lower()
    for r in REFS:
        if any(w.lower() in low for w in r["words"]):
            return r["path"], r["text"]
    return REF, REF_TEXT
# extra clips of her voice mixed into the voice colour (chosen by the measured sweep); [] = off
AUX = _json.loads(os.environ.get("GSV_AUX", "[]"))
SR = 32000
app = FastAPI()
client = httpx.AsyncClient(timeout=httpx.Timeout(60.0, connect=5.0))
STATE = {"streaming_mode": int(os.environ.get("GSV_STREAM", "2")), "gpt_streaming": True}


class TTSRequest(BaseModel):
    text: str
    language: str | None = None
    opts: dict | None = None  # per-request overrides of the GPT-SoVITS settings (for tuning)


DEFAULTS = {"top_k": 15, "top_p": 1, "temperature": 1, "repetition_penalty": 1.35, "seed": 42, "speed_factor": 1.0}


@app.get("/health")
async def health():
    return {"ok": True, "backend": "gpt-sovits v2ProPlus", "ref": os.path.basename(REF), "sample_rate": SR, "state": STATE}


@app.post("/mode")
async def mode(streaming_mode: int = 2, gpt_streaming: bool = True, x_clone_key: str = Header(default="")):
    if KEY and x_clone_key != KEY:
        raise HTTPException(401)
    STATE.update(streaming_mode=streaming_mode, gpt_streaming=gpt_streaming)
    return STATE


import glob, json, shutil, subprocess, threading, time
R = os.environ.get("GSV_ROOT", "/content/gsv/GPT-SoVITS"); PY = os.environ.get("GSV_PY", "/content/gsv/env/bin/python")
V = "v2ProPlus"; EXP = R + "/logs/hr"; JOBS = {}


def _files():
    return {"sovits": sorted(os.path.basename(f) for f in glob.glob(f"{R}/SoVITS_weights_{V}/*.pth")),
            "gpt": sorted(os.path.basename(f) for f in glob.glob(f"{R}/GPT_weights_{V}/*.ckpt"))}


@app.get("/files")
async def files(x_clone_key: str = Header(default="")):
    if KEY and x_clone_key != KEY:
        raise HTTPException(401)
    return {**_files(), "state": STATE, "jobs": {k: {kk: vv for kk, vv in v.items() if kk != "log"} for k, v in JOBS.items()}}


def _train(job, kind, epochs, tag, extra):
    """Train a variant in its own folder (fresh from the base model) and report the weights it saved."""
    try:
        name = f"hr{tag}"; exp = f"{R}/logs/{name}"
        if not os.path.exists(exp):
            shutil.copytree(EXP, exp, ignore=shutil.ignore_patterns("logs_*", "*.log", "eval"))
        env = dict(os.environ, version=V, hz="25hz", _CUDA_VISIBLE_DEVICES="0", MPLBACKEND="Agg", TEMP=R + "/TEMP",
                   PYTHONPATH=R + ":" + R + "/GPT_SoVITS")
        if kind == "gpt":
            import yaml
            c = yaml.safe_load(open(R + "/TEMP/tmp_s1.yaml"))
            c["train"].update(epochs=epochs, save_every_n_epoch=max(1, int(extra.get("save_every", epochs))), exp_name=name)
            c["train_semantic_path"] = exp + "/6-name2semantic.tsv"; c["train_phoneme_path"] = exp + "/2-name2text.txt"
            c["output_dir"] = exp + f"/logs_s1_{V}"
            if "lr" in extra: c["optimizer"]["lr"] = float(extra["lr"])
            cfg = f"{R}/TEMP/s1_{name}.yaml"; yaml.safe_dump(c, open(cfg, "w"))
            cmd = f"{PY} -s GPT_SoVITS/s1_train.py --config_file {cfg}"
        else:
            c = json.load(open(R + "/TEMP/tmp_s2.json"))
            c["train"].update(epochs=epochs, save_every_epoch=max(1, int(extra.get("save_every", epochs))))
            c["data"]["exp_dir"] = c["s2_ckpt_dir"] = exp; c["name"] = name
            if "lr" in extra: c["train"]["learning_rate"] = float(extra["lr"])
            cfg = f"{R}/TEMP/s2_{name}.json"; json.dump(c, open(cfg, "w"))
            cmd = f"{PY} -s GPT_SoVITS/s2_train.py --config {cfg}"
        log = f"{R}/TEMP/train_{name}_{kind}.log"
        JOBS[job].update(state="running", cmd=cmd, logfile=log)
        with open(log, "w") as f:
            rc = subprocess.run(cmd, shell=True, cwd=R, env=env, stdout=f, stderr=subprocess.STDOUT).returncode
        JOBS[job].update(state="done" if rc == 0 else f"failed rc={rc}", tail=open(log, errors="replace").read()[-1500:], files=_files())
    except Exception as e:  # noqa: BLE001
        JOBS[job].update(state=f"error {e!r}")


@app.post("/train")
async def train(kind: str = "gpt", epochs: int = 10, tag: str = "x", lr: float | None = None, save_every: int | None = None,
                x_clone_key: str = Header(default="")):
    if KEY and x_clone_key != KEY:
        raise HTTPException(401)
    if any(j["state"] in ("queued", "running") for j in JOBS.values()):
        raise HTTPException(409, "a training job is already running")
    job = f"{kind}-{tag}-{int(time.time())}"
    JOBS[job] = {"state": "queued", "kind": kind, "epochs": epochs, "tag": tag}
    extra = {k: v for k, v in {"lr": lr, "save_every": save_every}.items() if v is not None}
    threading.Thread(target=_train, args=(job, kind, epochs, tag, extra), daemon=True).start()
    return {"job": job}


@app.get("/job")
async def job_status(job: str, x_clone_key: str = Header(default="")):
    if KEY and x_clone_key != KEY:
        raise HTTPException(401)
    j = dict(JOBS.get(job, {"state": "unknown"}))
    if j.get("state") == "running" and j.get("logfile"):
        j["tail"] = open(j["logfile"], errors="replace").read()[-600:]
    return j


@app.post("/weights")
async def weights(gpt: str = "trained", sovits: str = "trained", x_clone_key: str = Header(default="")):
    """Switch between the fine-tuned and the base models, to compare them."""
    if KEY and x_clone_key != KEY:
        raise HTTPException(401)
    paths = {("gpt", "trained"): os.environ.get("GSV_GPT_TRAINED"), ("gpt", "base"): os.environ.get("GSV_GPT_BASE"),
             ("sovits", "trained"): os.environ.get("GSV_SOV_TRAINED"), ("sovits", "base"): os.environ.get("GSV_SOV_BASE")}
    out = {}
    for kind, which, ep in (("gpt", gpt, "set_gpt_weights"), ("sovits", sovits, "set_sovits_weights")):
        path = paths.get((kind, which)) or (f"{R}/GPT_weights_{V}/{which}" if kind == "gpt" else f"{R}/SoVITS_weights_{V}/{which}")
        r = await client.get(f"{API}/{ep}", params={"weights_path": path})
        out[kind] = f"{which}: {r.status_code} {r.text[:80]}"
    STATE.update(gpt=gpt, sovits=sovits)
    return out


@app.post("/tts")
async def tts(req: TTSRequest, x_clone_key: str = Header(default="")):
    if KEY and x_clone_key != KEY:
        raise HTTPException(401, "bad key")
    text = re.sub(r"\s+", " ", req.text).strip()
    if not text:
        raise HTTPException(400, "empty text")
    ref, ref_text = pick_ref(text)
    body = {"text": text, "text_lang": "en", "ref_audio_path": ref, "prompt_text": ref_text, "prompt_lang": "en",
            "text_split_method": "cut5", "batch_size": 1, "media_type": "raw", "parallel_infer": False,
            "streaming_mode": STATE["streaming_mode"], "gpt_streaming": STATE["gpt_streaming"],
            "aux_ref_audio_paths": AUX, **DEFAULTS, **(req.opts or {})}

    async def stream():
        async with client.stream("POST", f"{API}/tts", json=body) as r:
            if r.status_code != 200:
                raise RuntimeError((await r.aread())[:300])
            rest = b""
            async for chunk in r.aiter_bytes():
                chunk = rest + chunk
                cut = len(chunk) - len(chunk) % 2  # keep 16-bit samples whole
                rest = chunk[cut:]
                if cut:
                    yield chunk[:cut]

    return StreamingResponse(stream(), media_type="audio/L16", headers={"X-Sample-Rate": str(SR)})
