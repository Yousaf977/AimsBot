"""Make the agent's frequent lines in the HR voice, listen to each with a local Whisper, keep only perfect ones.

Run from hr-voice-agent, with the voice server up and no call in progress:
    C:/Users/Operations/aimsbot-voice-envs/check/Scripts/python.exe -u scripts/build_voice_bank.py [max_seconds]
Finished lines are skipped, so it can be stopped and run again. Restart the bot afterwards."""
import asyncio, hashlib, json, os, re, sys, time, wave
from datetime import date, timedelta
from pathlib import Path

import httpx, numpy as np, yaml
from dotenv import load_dotenv
from faster_whisper import WhisperModel

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "agent"))
from speakable import speakable  # noqa: E402

load_dotenv(ROOT / ".env")
CFG = yaml.safe_load((ROOT / "config.yaml").read_text(encoding="utf-8"))["tts"]["cloned"]
OUT = ROOT / "voices" / "bank"
SEEDS = (2024, 42, 7, 1234, 3407, 11, 99, 555, 8, 77)
FIXED = """Sorry, we hit a technical problem. Our HR team will call you back soon.|Sorry, I couldn't catch that. Could you please say it again?
We're almost out of time. Our HR team will share the rest. Thank you, goodbye!
Which day can you come?|What time can you come?|Can you come at that time?|Is that right?|Can you say that again?|Yes, please go ahead.
No problem, take your time.|Which day works for you?|Which day do you prefer?|Yes, we can talk.|Do you have any questions for me?|Please say yes or no.
Thank you for your time. Goodbye!|Thank you, goodbye!|Are you still there?|Yes, I can hear you.|Would you like to come for an interview?|Would you like to schedule an interview?
Would you like to book an interview for this role?|Do you have any questions about the role?|Sorry, I could not hear you clearly.|Okay.|Alright.|Thank you.|Hello, can you hear me?
Our HR team will call you back.|Our HR team will get back to you.|Is there anything else I can help you with?|What time can you come on that day?|One moment please.|You are welcome.
The starting salary is fifty thousand rupees per month.|The starting salary is forty thousand rupees per month.|The working hours are 3:00 PM to 11:00 PM, Monday to Saturday.
Sunday is off. The first Saturday of every month is a paid holiday.|Our Faisalabad office is at Main ChenOne Road, Regent Mall, 1st Floor, D-Ground.
Our Lahore office is at Office 301, 3rd Floor, Ali Trade Center, Main MM Alam Road.|Our Islamabad office is at Plot 81, Street 10, I-9/2.
What time can you come between 4:00 PM and 11:00 PM?|Just to confirm, you are not interested in this job?"""


def lines() -> list[str]:
    out = [t.strip() for t in re.split(r"[|\n]", FIXED) if t.strip()]
    days, d = [], date.today()
    while len(days) < 4:
        d += timedelta(days=1)
        if d.weekday() != 6 and not (d.weekday() == 5 and d.day <= 7):
            days.append(f"{d:%A}, {d:%B} {d.day}")
    out += [f"What time can you come on {x}?" for x in days]
    out += [f"We have interviews on {days[0]} and {days[1]}."]
    out += [f"So, {x} at {h}:00 PM. Is that right?" for x in days for h in range(4, 11)]
    return list(dict.fromkeys(out))


def words(t: str) -> list[str]:
    t = speakable(re.sub(r"(\d)\s*([ap])\.?m\.?", r"\1 \2m", t.replace("-", " "), flags=re.I), {}).lower().replace("alright", "all right")
    return re.sub(r"[^a-z0-9 ]", "", t.replace("-", " ")).split()


async def main(limit: float) -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    index_file = OUT / "index.json"
    index = json.loads(index_file.read_text(encoding="utf-8")) if index_file.exists() else {}
    ear = WhisperModel("base.en", device="cpu", compute_type="int8", cpu_threads=3)
    head = {"X-Clone-Key": os.environ["CLONE_TTS_KEY"], "bypass-tunnel-reminder": "1"}
    started, failed = time.time(), []
    async with httpx.AsyncClient(timeout=40) as c:
        for text in lines():
            if text in index:
                continue
            if time.time() - started > limit:
                print("time is up; run again for the rest"); break
            say, heard = speakable(text, CFG.get("pronounce") or {}), ""
            for seed in SEEDS:
                try:
                    r = await c.post(os.environ["CLONE_TTS_URL"] + "/tts", headers=head,
                                     json={"text": say, "language": "English", "opts": {**CFG["opts"], "seed": seed}})
                except httpx.HTTPError as e:  # the free tunnel drops a request now and then
                    print(f"     retry after {e.__class__.__name__}", flush=True); await asyncio.sleep(2); continue
                if r.status_code != 200:  # noqa
                    continue
                pcm = r.content[:len(r.content) // 2 * 2]
                rate = int(r.headers.get("x-sample-rate", 32000))
                x = np.frombuffer(pcm, np.int16).astype(np.float32) / 32768
                y = np.interp(np.arange(0, len(x), rate / 16000), np.arange(len(x)), x).astype(np.float32)
                heard = " ".join(s.text for s in ear.transcribe(y, language="en", beam_size=1, initial_prompt="AIMS Technologies HR. Faisalabad, Lahore, Islamabad, Main ChenOne Road, Regent Mall, D-Ground, fifty thousand rupees.")[0]).strip()
                if words(heard) == words(text):
                    name = hashlib.md5(text.encode()).hexdigest()[:12] + ".wav"
                    with wave.open(str(OUT / name), "wb") as w:
                        w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate); w.writeframes(pcm)
                    index[text] = name
                    index_file.write_text(json.dumps(index, ensure_ascii=False, indent=1), encoding="utf-8")
                    print(f"ok   seed {seed}: {text}", flush=True)
                    break
            else:
                failed.append(text); print(f"NONE {text}  (last heard: {heard!r})", flush=True)
    print(f"{len(index)} lines in the bank, {len(failed)} without a perfect take")


asyncio.run(main(float(sys.argv[1]) if len(sys.argv) > 1 else 900))
