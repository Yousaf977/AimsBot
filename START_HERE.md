# AIMSBOT: all in one

Snapshot of 30 December 2026.

| Folder | What it is |
|---|---|
| `backend/` | CRM server and the WhatsApp, Messenger and Instagram recruitment bot (Node.js) |
| `frontend/` | HR dashboard (React). Build it with `npm run build` |
| `voice-agent/` | HR voice agent that talks to candidates and books interviews (Python) |
| `docs/`, `README.md` | Documentation of the bot and CRM |

## Not in this repository

For safety these are left out: passwords and API keys, the live database, candidate data, call recordings and transcripts, the HR voice recording, and the Kaggle/Colab scripts that have a key inside. The project does not run until you add your own keys.

## 1. CRM and WhatsApp bot

Needs Node.js 22.5 or newer.

1. In `backend/`, copy `.env.example` to `.env` and fill in the values.
2. In `backend/`, run `npm install`, then `npm start`.
3. To work on the dashboard, run `npm install` and `npm run dev` in `frontend/`.

More detail is in `README.md`.

## 2. Voice agent

Needs Python 3.12, free Groq and Gemini keys, and ffmpeg for call recordings.

1. In `voice-agent/`, copy `.env.example` to `.env` and fill in the keys. `CRM_VOICE_AGENT_KEY` can be any long random text for the demo.
2. Run `pip install -r requirements.txt`.
3. Set `AIMSBOT_BACKEND` to the full path of this `backend/` folder, then run `scripts/run_demo_crm.sh` in Git Bash. It starts a demo CRM with made-up candidates.
4. Optional: copy `open_questions.example.md` to `open_questions.md`. It holds HR's answers to extra questions.
5. Run `python bot.py -t webrtc --port 7860` and open http://localhost:7860/client/

WhatsApp calls: copy `whatsapp/test_callers.example.txt` to `test_callers.txt` and read the notes in `whatsapp/relay.py` and `whatsapp/switch.py` first. They change where a live number's messages go.

## Status

- The CRM and chat bot are in use. The voice agent is still in testing: listening to Urdu and answer speed (1.5 to 3 seconds) need more work.
- Call recording is on by default. Tell callers, or set `record_calls: false` in `voice-agent/config.yaml`.
