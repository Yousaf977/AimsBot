AUDIO = "PUT_BASE64_OF_YOUR_REFERENCE_OGG_HERE"
SEGS = {}  # fill in: reference start/end and its exact words
REF = 1
LINES = ["Hello Ali Raza! This is AIMS Technologies HR, about your job application. Can we talk for two minutes?", "Which day can you come?", "The starting salary is fifty thousand rupees per month, and the working hours are three PM to eleven PM.", "So, Wednesday, December thirtieth at six PM at our Faisalabad office. Is that right?"]

import base64, json, os, subprocess, sys, time
W="/tmp/c"; OUT="/kaggle/working"; os.makedirs(W, exist_ok=True); T0=time.time()
open(W+"/a.ogg","wb").write(base64.b64decode(AUDIO))
S=SEGS[REF]
subprocess.run(f"ffmpeg -v error -y -ss {S['start']} -to {S['end']} -i {W}/a.ogg -ac 1 -ar 24000 {W}/ref.wav", shell=True, check=True)
subprocess.run(f"cp {W}/ref.wav {OUT}/0_REAL_HR.wav", shell=True)
open(W+"/job.json","w").write(json.dumps({"ref": W+"/ref.wav", "text": S["text"], "lines": LINES, "out": OUT}))
COMMON="""
import json, time, sys, traceback, numpy as np, soundfile as sf, torch
J=json.load(open('/tmp/c/job.json'))
def save(tag, fn):
    fn('Hello there.')
    for i,t in enumerate(J['lines']):
        a=time.time(); w,sr=fn(t); w=np.asarray(w,dtype='float32').squeeze(); d=time.time()-a
        sf.write(f"{J['out']}/{tag}_{i+1}.wav", w, sr); print(tag, i+1, f'made {len(w)/sr:.1f}s audio in {d:.1f}s', flush=True)
"""
JOBS={
"voxcpm2": ("voxcpm soundfile torch==2.8.0 torchaudio==2.8.0", """
from voxcpm import VoxCPM
m=VoxCPM.from_pretrained('openbmb/VoxCPM2', load_denoiser=False)
save('voxcpm2', lambda t:(m.generate(text=t, prompt_wav_path=J['ref'], prompt_text=J['text'], reference_wav_path=J['ref']), m.tts_model.sample_rate))
"""),
"qwen17": ("qwen-tts soundfile", """
from qwen_tts import Qwen3TTSModel
m=Qwen3TTSModel.from_pretrained('Qwen/Qwen3-TTS-12Hz-1.7B-Base', device_map='cuda:0', dtype=torch.float32)
def f(t):
    w,sr=m.generate_voice_clone(text=t, language='English', ref_audio=J['ref'], ref_text=J['text']); return w[0],sr
save('qwen17', f)
"""),
"chatterbox": ("chatterbox-tts soundfile setuptools<81", """
from chatterbox.tts import ChatterboxTTS
m=ChatterboxTTS.from_pretrained(device='cuda')
save('chatterbox', lambda t:(m.generate(t, audio_prompt_path=J['ref'], exaggeration=0.5, cfg_weight=0.3).cpu().numpy(), m.sr))
"""),
}
subprocess.run("pip -q install uv; apt-get -qq install -y sox >/dev/null 2>&1; nvidia-smi --query-gpu=name,memory.total --format=csv,noheader", shell=True)
procs={}
JOBS.pop("qwen17")  # done in version 1
for n,(pk,code) in JOBS.items():   # installs do not depend on each other
    q=" ".join(f"'{x}'" for x in pk.split())
    procs[n]=subprocess.Popen(f"uv venv -q --python 3.11 {W}/{n} && uv pip install -q --python {W}/{n}/bin/python {q}", shell=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
for n,p in procs.items():
    o,_=p.communicate(); print(f"[{(time.time()-T0)/60:.1f} min] install {n}: {p.returncode} {o[-600:] if p.returncode else ''}", flush=True)
for n,(pk,code) in JOBS.items():
    open(f"{W}/job_{n}.py","w").write(COMMON+code)
    try: p=subprocess.run([f"{W}/{n}/bin/python", f"{W}/job_{n}.py"], capture_output=True, text=True, timeout=900)
    except subprocess.TimeoutExpired: print(n,"TIMEOUT",flush=True); continue
    print(f"[{(time.time()-T0)/60:.1f} min] {n}\n{p.stdout[-1500:]}", p.stderr[-1800:] if p.returncode else "", flush=True)
