# AIMS HR Voice Assistant

An AI voice assistant for the AIMS Technologies HR team (Faisalabad, Lahore, Islamabad).

It calls a job candidate, answers their questions, and books a walk-in interview in the company CRM.

- It understands Urdu, Roman Urdu, Hindi, English, and a mix of them.
- It always answers in English. This is on purpose (setting `language.reply: "en"`).
- It answers only from `company_faq.md`. If the answer is not there, it asks HR to call the candidate back.
- It greets the candidate like this: "Hello! This is AIMS Technologies HR, about your job application. Can we talk for two minutes?" It never says the candidate's name.
- It does not say "I am an AI" by itself. If the candidate asks "are you a bot?", it says honestly that it is the AI assistant of AIMS HR. It never claims to be a human.
- Today the "call" happens in a web browser. Real phone calls are coming next.

It uses only free tools:

| Part | What it does | Tool |
|---|---|---|
| Ears | Turns the candidate's speech into text | Groq Whisper large-v3, language `ur` |
| Brain | Decides what to say, books interviews | Groq `qwen/qwen3.8-27b`. Backup: Gemini 3.5 Flash-Lite (used automatically if Groq fails) |
| Voice | Speaks the answer | Free Microsoft Edge voice `en-IN-NeerjaNeural`. Backup: Gemini TTS. Optional: the HR person's cloned voice |
| Call | Browser audio | Pipecat 1.19 with SmallWebRTC, Silero voice detection |

---

## Folder structure

```
hr-voice-agent/
  README.md               This file
  config.yaml             All settings (no secrets). See the settings table below.
  .env.example            Template for the secret keys. Copy it to .env
  .env                    Your secret keys. Private. Never share, never put in git.
  .gitignore              Keeps .env, voices/, logs/ and data/ out of git
  requirements.txt        Python packages for the agent
  company_faq.md          Everything the assistant is allowed to say about the company
  bot.py                  Starts the web call (open it in the browser)
  agent/
    call.py               Builds one call: ears -> brain -> voice, fillers, time limit, errors
    prompts.py            The assistant's instructions and fixed lines (greeting, goodbye)
    tools.py              Actions the brain can take: get slots, book, confirm, HR callback, not interested, end call
    booking.py            Talks to the CRM (or a local JSON file) to read candidates and save bookings
    tts.py                The voices: Edge free voice, Gemini backup voice, streaming and cache
    tts_cloned.py         Client for the cloned HR voice running on Google Colab
    lang.py               Detects the language/script of a sentence
    settings.py           Reads config.yaml and .env
    transcript.py         Writes every call to logs/transcripts/
  colab/
    HR_voice_clone.ipynb  Google Colab notebook that runs the cloned voice on a free GPU
    clone_server.py       The cloned-voice server inside that notebook
    make_notebook.py      Rebuilds the notebook after clone_server.py is changed
  scripts/
    run_demo_crm.sh       Starts a throwaway demo CRM on port 3111 with 3 made-up candidates
    demo_crm_preload.cjs  Fills that demo CRM (in memory only, nothing touches real data)
  tests/
    test_questions.py     Asks the brain 10 typical candidate questions (text only)
    test_tts.py           Makes 10 sample sentences with each voice and times them
  voice_tools/
    prepare_reference.py  Cleans the HR recording and cuts reference.wav for cloning
    analyze_reference.py  Checks a recording: length, loudness, noise, and transcribes it
    clone_preview_cpu.py  Makes a few cloned-voice samples on this PC (slow, for listening only)
  docs/
    RECORDING_GUIDE.md    How to record a better HR voice sample
    DEMO_CHECKLIST.md     Checklist and script for the demo
  voices/hr/              The HR recording and reference.wav / reference.txt. Private.
  logs/                   Call transcripts and test audio. Private.
  data/                   Bookings file when booking_backend is "json". Private.
```

---

## Setup on Windows (from scratch)

The project lives on `S:\Yousaf\aimsbot-voice-agent\hr-voice-agent\`.
The Python environments live on C:, because S: is a slow network drive and Python loads too slowly from it.

You need: Windows 10/11, internet, Git for Windows (for Git Bash), Node.js, and ffmpeg (only for `prepare_reference.py`).

### 1. Install uv (the Python installer)

Open PowerShell and run:

```powershell
powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"
```

Close PowerShell and open it again. Check it works: `uv --version`

### 2. Create the agent environment (needed)

```powershell
mkdir C:\Users\Operations\aimsbot-voice-envs
cd C:\Users\Operations\aimsbot-voice-envs
uv venv agent --python 3.12
cd S:\Yousaf\aimsbot-voice-agent\hr-voice-agent
uv pip install --python C:\Users\Operations\aimsbot-voice-envs\agent\Scripts\python.exe -r requirements.txt aiortc numpy
```

uv downloads Python 3.12 by itself if it is missing.

### 3. Create the clone environment (optional)

Only needed to make cloned-voice samples on this PC with `voice_tools\clone_preview_cpu.py`.
The live cloned voice runs on Google Colab, not here.

```powershell
cd C:\Users\Operations\aimsbot-voice-envs
uv venv clone --python 3.12
uv pip install --python C:\Users\Operations\aimsbot-voice-envs\clone\Scripts\python.exe torch torchaudio --index-url https://download.pytorch.org/whl/cpu
uv pip install --python C:\Users\Operations\aimsbot-voice-envs\clone\Scripts\python.exe qwen-tts soundfile numpy
```

### 4. Make your .env file (secret keys)

1. In the project folder, copy `.env.example` and name the copy `.env`.
2. Open `.env` in Notepad and fill in:

| Key | Where to get it |
|---|---|
| `GROQ_API_KEY` | Free at https://console.groq.com/keys. Use a **separate Groq account** from the WhatsApp bot, so they do not share the free limit. |
| `GEMINI_API_KEY` | Free at https://aistudio.google.com/apikey (Google AI Studio). |
| `CRM_VOICE_AGENT_KEY` | Same value as `voice_agent_api_key` in the CRM settings. For the demo CRM, type any long random text: the demo CRM reads it from this file. |
| `CLONE_TTS_URL`, `CLONE_TTS_KEY` | Leave empty for now. The Colab notebook prints them (see "Switch to the cloned voice"). |

Never send `.env` to anyone and never put it in git.

---

## Run the demo

You need two windows: one for the demo CRM, one for the bot.

### 1. Start the demo CRM

Open **Git Bash** and run:

```bash
cd /s/Yousaf/aimsbot-voice-agent/hr-voice-agent
bash scripts/run_demo_crm.sh
```

- It runs the real CRM code from `C:/Users/Operations/Desktop/aimsbot/backend`, but with an empty in-memory database.
- It adds 3 made-up candidates:
  1. Ali Raza, Faisalabad, no interview yet (the assistant books one)
  2. Sana Malik, Lahore, already booked in 2 days at 6 PM (the assistant confirms or reschedules)
  3. Hamza Iqbal, Islamabad, no interview yet
- CRM screen: http://localhost:3111, login `admin` / `demo-pass`.
- Everything is lost when you close this window. Do not close it until you have shown the booking.

### 2. Start the bot

Open **PowerShell** and run:

```powershell
cd S:\Yousaf\aimsbot-voice-agent\hr-voice-agent
C:\Users\Operations\aimsbot-voice-envs\agent\Scripts\python bot.py --host 127.0.0.1 --port 7860
```

Wait about 20 seconds until it is ready.

### 3. Make a call

1. Put on **headphones** (otherwise the bot hears itself through the speakers).
2. Open http://127.0.0.1:7860/client/ in Chrome or Edge.
3. Click **Connect** and allow the microphone.
4. The assistant greets you. Talk normally, in Urdu or English.

Which candidate is "called": `call.candidate_id` in `config.yaml` (now `"1"` = Ali Raza). Change it to `"2"` for Sana Malik, then restart the bot.

### 4. Read the transcript

Every call is saved in `logs\transcripts\` as `<date>_<time>_<name>.txt` (easy to read) and `.jsonl` (for developers).
It includes what both sides said, the response time of each answer, and any booking.

### How fast is it?

- When the candidate stops talking, the assistant waits 0.8 s of silence (`vad.stop_secs` 0.3 + `vad.end_of_turn_secs` 0.5) to be sure they finished.
- A short filler ("Okay.", "Sure.", "Right.", "Alright.", "I see.") plays almost at once.
- The real answer starts about **2 to 4 seconds** after the candidate stops. The target was 1.5 s. Thanks to the filler it feels like about 1 second.

---

## Run the tests

Run them from the project folder in PowerShell.

### Questions test (brain only, no audio)

```powershell
C:\Users\Operations\aimsbot-voice-envs\agent\Scripts\python tests\test_questions.py
```

- Asks 10 typical questions (salary, "salary is low", permanent job, "are you a bot?", rejection, timings, work from home, booking).
- Prints each answer and how long it took.
- Start the demo CRM first: the interview-slot question reads real slots from it. Nothing is booked.
- Note: this test uses the **Gemini** model (`llm.gemini_model`), not Groq. It needs `GEMINI_API_KEY`.

### Voice test

```powershell
C:\Users\Operations\aimsbot-voice-envs\agent\Scripts\python tests\test_tts.py edge gemini cloned
```

- Makes 10 sample sentences (Urdu, Hindi, English) with each voice you name: `edge`, `gemini`, `cloned`. Name one or more.
- Prints the time per sentence and a summary.
- Saves the audio in `logs\tts_samples\<voice>\` so you can listen.
- `gemini` only allows a few lines per minute on the free tier, so some may fail.
- `cloned` is skipped if `CLONE_TTS_URL` is empty. It is English only, so the Urdu and Hindi lines fail on purpose.

---

## Switch to the cloned voice

The cloned voice is the HR person's own voice, made by Qwen3-TTS 0.6B Base (English only, Apache-2.0 licence).
It runs on a free Google Colab T4 GPU with faster-qwen3-tts. Its authors measured about 0.9 s to first audio on a T4.

1. Open `colab\HR_voice_clone.ipynb` in Google Colab (https://colab.research.google.com, File -> Upload notebook).
2. Click **Runtime -> Change runtime type -> T4 GPU**.
3. Click **Runtime -> Run all**.
4. When asked, upload `voices\hr\reference.wav` and `voices\hr\reference.txt`.
5. Wait for the cell "4. Start the server" to finish (first time 3 to 6 minutes). It prints two lines:
   `CLONE_TTS_URL=https://....trycloudflare.com` and `CLONE_TTS_KEY=...`
6. Paste both lines into `.env` (replace the old ones).
7. In `config.yaml` set `tts:` -> `mode: "cloned"`.
8. Restart the bot (Ctrl+C in its window, then start it again).
9. Keep the Colab tab open.

Good to know:

- The address changes **every time** the notebook runs. Paste the new lines and restart the bot each time.
- Colab stops after about 90 minutes idle, or about 12 hours in total. Then run all again.
- If the cloned voice gives no audio within 3 seconds (`tts.cloned.timeout_secs`), that sentence is spoken with the free voice. The call goes on.
- To go back to the free voice, set `mode: "free_voice"` and restart the bot.
- The quality depends on the recording. See `docs\RECORDING_GUIDE.md`.

---

## Settings (config.yaml)

Restart the bot after any change.

| Setting | Now | What it does |
|---|---|---|
| `company.faq_file` | `company_faq.md` | File with all company facts. The assistant answers only from it. |
| `language.reply` | `en` | `en` = always answer in English. `match` = answer in the candidate's language. |
| `stt.language` | `ur` | Language Whisper listens for. Never leave empty (see troubleshooting). |
| `stt.hint` | Urdu words | Words Whisper should expect (interview, salary, city names). |
| `llm.provider` | `groq` | Main brain: `groq` or `gemini`. |
| `llm.backup_provider` | `gemini` | Used automatically if the main brain fails. `""` = off. |
| `llm.groq_model` | `qwen/qwen3.8-27b` | Groq model. |
| `llm.groq_reasoning` | `none` | `none` = no thinking step, fastest. |
| `llm.gemini_model` | `gemini-3.5-flash-lite` | Gemini model (backup brain and the questions test). |
| `llm.temperature` | `0.3` | Lower = more careful, less creative answers. |
| `llm.max_tokens` | `160` | Maximum answer length. |
| `tts.mode` | `free_voice` | `free_voice` or `cloned`. |
| `tts.cloned.timeout_secs` | `3.0` | Seconds to wait for the cloned voice before using the free voice. |
| `tts.free_voice.voices` | en: `en-IN-NeerjaNeural`; ur: `ur-IN-GulNeural`, `ur-PK-UzmaNeural` | Edge voices per language. The first one is used, the next one if it fails. |
| `tts.free_voice.rate` | `+0%` | Speaking speed, for example `+10%` is faster. |
| `tts.backup` | `gemini` | Voice used if every Edge voice fails. `""` = off. |
| `vad.stop_secs` | `0.3` | Silence that counts as "stopped speaking". |
| `vad.end_of_turn_secs` | `0.5` | Extra silence before the assistant answers. Raise it if it cuts candidates off. |
| `vad.idle_timeout_secs` | `25` | After this much silence it asks "Are you still there?", the next time it says goodbye. |
| `call.fillers` | Okay. Sure. Right. Alright. I see. | Short words played at once while the answer is prepared. `[]` = off. |
| `call.filler_delay_secs` | `0.15` | Delay before the filler. |
| `call.max_minutes` | `9` | The call ends politely before this limit. |
| `call.booking_backend` | `crm` | `crm` = save in the CRM. `json` = save in `data\bookings.json`. |
| `call.crm_base_url` | `http://localhost:3111` | CRM address. Now the demo CRM. Use the live CRM only when you are sure. |
| `call.candidate_id` | `1` | CRM candidate for the web call. Blank = use `demo_candidate`. |
| `call.demo_candidate` | Ali Raza, Faisalabad | Used when no CRM candidate can be loaded. |
| `logging.transcripts_dir` | `logs/transcripts` | Where transcripts go. |

---

## Troubleshooting

Look at the bot's PowerShell window first. It shows what was heard, the answer time ("Response latency"), and errors.

**The bot hears nothing / does not answer**
1. Check the browser asked for the microphone and you clicked Allow (lock icon next to the address).
2. In the client page, check the right microphone is selected.
3. Check Windows sound settings: the headset microphone is the default and not muted.
4. If the window says `GROQ_API_KEY is missing`, fill in `.env` and restart.
5. "Ignored Whisper noise transcript" means only noise was heard. Speak closer to the microphone.

**My Urdu comes out as English text in the transcript**
- `stt.language` in `config.yaml` must be `"ur"`. If it is empty, Pipecat sends "en" and Whisper translates Urdu into English. Set it back to `"ur"` and restart.

**Answers are slow (more than 4 seconds)**
1. Check the internet connection.
2. "switching to gemini" in the window means Groq failed or hit its free limit. Gemini is slower. Wait a few minutes, or use a fresh Groq key.
3. With the cloned voice: slow Colab adds delay. Set `mode: "free_voice"` and restart to compare.
4. Close other heavy programs on the PC.

**Edge voice errors ("edge-tts ... failed", "all Edge voices failed")**
1. Usually an internet problem or Microsoft refusing requests for a while. The bot tries the next voice, then Gemini TTS.
2. Gemini TTS allows only a few lines per minute, so long calls may still go quiet.
3. Test with `tests\test_tts.py edge`. If one voice always fails (like `ur-PK-UzmaNeural` did), move it to the end of the list.

**The cloned voice stopped / the Colab address changed**
1. Colab stopped (idle 90 minutes, or 12 hours) or the notebook was run again.
2. Run all in Colab again, paste the two new lines into `.env`, restart the bot.
3. Meanwhile every sentence falls back to the free voice, so calls still work.
4. If `CLONE_TTS_URL` is empty, the bot logs "cloned voice is not available" and uses the free voice.

**"Could not load candidate 1 from the CRM; using the demo candidate"**
- The demo CRM is not running, or `CRM_VOICE_AGENT_KEY` changed after the CRM was started. Restart the demo CRM, then the bot.

---

## Known limitations

- The real answer takes about 2 to 4 seconds. The filler hides some of it, but it is slower than a person.
- Replies are English only, by design. The cloned voice is English only too.
- Free tiers have limits. Groq or Gemini can be busy; the Gemini voice allows only a few lines per minute.
- The cloned voice needs a Colab tab open. Its address changes every run, and Colab stops after about 90 minutes idle.
- The current HR recording is noisy (about 15 dB signal-to-noise after cleaning, target 30+). A new recording will make the clone sound better. See `docs\RECORDING_GUIDE.md`.
- Speech recognition sometimes mishears names, numbers, and heavy background noise.
- The assistant knows only what is in `company_faq.md`. That file is a draft from the CRM and HR must check it. Known errors: office hours say "3:00 PM to 11:00 AM" (should be 3 PM to 11 PM), a position called "it", and the Islamabad salary.
- The demo CRM forgets everything when it stops.
- Web browser calls only. Phone calls are coming next.

## Privacy

- The HR recording (`voices\`), transcripts (`logs\`), bookings (`data\`) and `.env` are private. `.gitignore` keeps them out of git.
- The HR person gave permission to use her voice for this project only.
- The recording uploaded to Colab stays in that Colab session and is deleted when the session ends.
