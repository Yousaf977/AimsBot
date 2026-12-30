"""Makes a few sample lines in the cloned HR voice on this PC's CPU (slow, for listening only).

Run with the clone environment:
  C:\\Users\\Operations\\aimsbot-voice-envs\\clone\\Scripts\\python voice_tools\\clone_preview_cpu.py
Output: logs/clone_preview/*.wav
"""

import os
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
os.environ.setdefault("HF_HOME", r"C:\Users\Operations\aimsbot-voice-envs\hf-cache")  # on C: for fast loading (user OK, 2026-12-23)

import soundfile as sf  # noqa: E402
import torch  # noqa: E402
from qwen_tts import Qwen3TTSModel  # noqa: E402

LINES = sys.argv[1:] or [
    "Assalam-o-Alaikum Ali! This is AIMS Technologies HR calling. Do you have two minutes to talk?",
    "Your interview is booked for Monday at six PM at our Faisalabad office.",
]
torch.set_num_threads(os.cpu_count() or 4)
ref_wav = ROOT / "voices" / "hr" / "reference.wav"
ref_txt = (ROOT / "voices" / "hr" / "reference.txt").read_text(encoding="utf-8").strip()
out = ROOT / "logs" / "clone_preview"
out.mkdir(parents=True, exist_ok=True)

t = time.time()
model = Qwen3TTSModel.from_pretrained("Qwen/Qwen3-TTS-12Hz-0.6B-Base", device_map="cpu", dtype=torch.float32)
print(f"model loaded in {time.time() - t:.0f}s")
prompt = model.create_voice_clone_prompt(ref_audio=str(ref_wav), ref_text=ref_txt, x_vector_only_mode=False)
for i, text in enumerate(LINES, 1):
    t = time.time()
    wavs, sr = model.generate_voice_clone(text=text, language="English", voice_clone_prompt=prompt)
    path = out / f"clone_{i:02d}.wav"
    sf.write(path, wavs[0], sr)
    print(f"{path.name}: {time.time() - t:.0f}s on CPU for {len(wavs[0]) / sr:.1f}s of speech | {text}")
