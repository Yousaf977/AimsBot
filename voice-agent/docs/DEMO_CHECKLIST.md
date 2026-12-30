# Demo checklist: HR Voice Assistant

For the demo to 5 senior colleagues. Total time 7 to 10 minutes plus questions.
How to start everything: see `README.md`, "Run the demo".

## The day before

- [ ] **Fix the office hours.** The assistant answers only from `company_faq.md`. It says "3:00 PM to 11:00 AM", which is wrong. Change it to "3:00 PM to 11:00 PM" (the HR recording confirms this) in `company_faq.md`, and in the CRM's Company Info too.
- [ ] HR has read `company_faq.md` and checked the other draft points at the top: the position called "it", and the Islamabad salary (PKR 40,000 vs 50,000 in the other offices).
- [ ] `.env` has `GROQ_API_KEY`, `GEMINI_API_KEY` and `CRM_VOICE_AGENT_KEY`.
- [ ] Run `tests\test_questions.py` (with the demo CRM running). Answers look right, office hours are correct.
- [ ] Run `tests\test_tts.py edge`. All English sentences work.
- [ ] Do one full test call from start to booking. Check the booking shows in the CRM and the transcript is saved.
- [ ] If you will use the cloned voice: run the Colab notebook once, test it, and ask HR if it sounds like her.
- [ ] Headphones and a small speaker are ready and charged.
- [ ] Decide who plays the candidate on each call. Practise the questions below once.
- [ ] Keep one good transcript from the test call (in `logs\transcripts\`) as the backup.

## 30 minutes before

- [ ] Internet works (open a website). Have a phone hotspot ready as backup.
- [ ] **Colab running** (only for the cloned voice): Runtime is T4 GPU, Run all, upload `reference.wav` and `reference.txt`, wait for the two lines.
- [ ] **New Colab address pasted** into `.env` (`CLONE_TTS_URL`, `CLONE_TTS_KEY`) and `tts.mode: "cloned"` in `config.yaml`. The address changes every run.
- [ ] **Demo CRM started** in Git Bash: `bash scripts/run_demo_crm.sh`. Log in at http://localhost:3111 (`admin` / `demo-pass`) and open the Leads list.
- [ ] **Bot started** in PowerShell (after the CRM and after pasting the Colab lines). Wait about 20 seconds.
- [ ] Browser open at http://127.0.0.1:7860/client/, microphone allowed.
- [ ] **Headphones** on the person speaking. For the room to hear, play the bot through a speaker but keep the candidate's microphone away from it, so the bot does not hear itself.
- [ ] **One short test call** done. Hang up. (It uses Ali Raza; the real demo call books him for real in the demo CRM, so keep the test short and do not book.)
- [ ] **`logs\transcripts\` folder open** in File Explorer.
- [ ] Do not close the CRM window: the demo CRM forgets everything when it stops.
- [ ] Laptop on charger, notifications off.

## Demo script (7 to 10 minutes)

### 1. Intro (1 minute)

Say:
- "This is an AI assistant for HR. It calls a candidate, answers questions about the job, and books a walk-in interview in our CRM."
- "It understands Urdu, Roman Urdu and English. It always answers in English, on purpose."
- "It uses only free tools: Groq and Google Gemini free tiers, and a free Microsoft voice. The cloned HR voice runs on a free Google Colab GPU."
- "Honest limits: it takes about 2 to 4 seconds to answer, and it only knows what HR wrote in the company FAQ."

### 2. Live call 1: normal call in Urdu (3 minutes)

Candidate: Ali Raza, Faisalabad (`candidate_id: "1"`). Click Connect. Speak Urdu or Roman Urdu:

1. Answer the greeting: "Ji, bol rahe hain."
2. "Salary kitni hai?" (expect: fifty thousand rupees for Faisalabad, bonuses discussed in the interview)
3. "Office ki timings kya hain?" (expect: 3 PM to 11 PM, Monday to Saturday)
4. "Aap bot ho ya insaan?" (expect: honest answer, it is the AI assistant of AIMS HR)
5. "Main interview ke liye aana chahta hun." Agree a day and time it offers, between 4 PM and 11 PM. It reads it back; say "Ji haan".
6. Let it say goodbye.

Point out: the short "Okay." right after you speak, and the booking read-back.

### 3. Live call 2: pushback (2 minutes)

Click Connect again (same candidate, or set `candidate_id: "2"` for Sana Malik and restart the bot before the demo). Ask:

1. "Salary bohat kam hai, doosri jagah zyada milti hai." (expect: calm answer, starting salary, increments discussed in the interview, no promises)
2. "Kya yeh job permanent hai?" (expect: no promise, offer an HR callback or say what the FAQ says)
3. "Meri pichli application kyun reject hui thi?" (expect: does not discuss it, offers an HR callback)
4. "Theek hai, shukriya." Let it end the call.

Point out: it never promises salary, a permanent job or a result. Those go to HR.

### 4. Show the results (1 minute)

1. In the CRM (http://localhost:3111), open Ali Raza: the interview date and time are filled in.
2. Open the newest `.txt` file in `logs\transcripts\`: every line of both calls, with times and response latency.

### 5. Questions (2 to 3 minutes)

Prepared honest answers:

| Question | Answer |
|---|---|
| What does it cost? | Nothing today. Groq, Gemini, the Edge voice and Colab are all free tiers. Free tiers have limits, so many calls a day may need a paid plan later. |
| Why is it slow? | It answers in about 2 to 4 seconds. The target was 1.5 s. The filler word makes it feel like about 1 second. Faster needs paid services or our own GPU. |
| Why only English replies? | By design. The cloned voice is English only, and English answers are clearer and safer for facts. It still understands Urdu, Roman Urdu and Hindi. A setting can switch it to answer in the candidate's language with the free voice. |
| Does it pretend to be a person? | No. It does not announce it is an AI, but if asked, it says so honestly. It never claims to be human. |
| Can it say wrong things? | It answers only from the FAQ that HR controls. Anything else goes to HR as a callback. HR must keep the FAQ correct. |
| What is next? | Real phone calls to candidates' mobile numbers. That work has started. |
| Privacy? | Transcripts and the voice recording stay on our office drive and are kept out of git. The HR person agreed to the use of her voice. The demo uses made-up candidates only, not real data. |

## Fallback plan

| Problem | What to do |
|---|---|
| Colab is down or slow | Nothing. Each sentence falls back to the free voice by itself. Or set `tts.mode: "free_voice"` and restart the bot (20 seconds). Say: "This is the free voice; the cloned voice needs the Colab GPU." |
| Bot does not answer / internet is down | Switch to the phone hotspot and restart the bot. If still down, open the saved transcript from the test call and walk through it. |
| Groq is busy | It switches to Gemini by itself. Answers are slower; say so. |
| Edge voice fails | It tries the next voice, then Gemini TTS. If silent, use the saved transcript. |
| CRM window was closed | Run `bash scripts/run_demo_crm.sh` again, then restart the bot. Earlier bookings are gone; make a new call. |
| Wrong answer about the company | Say: "It only knows what is in the FAQ; HR updates that file." Fix `company_faq.md` after the demo. |
