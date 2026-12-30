# How to record a better HR voice sample

The cloned voice copies the recording, noise included. A clean recording gives a clean clone.

The current recording is about 81 seconds long and has background noise (about 15 dB signal-to-noise after cleaning; we want 30 dB or more).
The part used for cloning (`reference.wav`) is 22.5 seconds, cut from 34.9 s to 57.4 s.

## Consent first

- The HR person gave permission to use her voice for this project. Keep it that way: ask her again before any new use.
- Store the recording only in `voices\hr\` on the S: drive. Do not send it on WhatsApp or email, and do not upload it anywhere except the project's Colab notebook.
- Never put the recording in git. `.gitignore` already blocks the `voices\` folder.
- If she asks, delete the recording and everything made from it (`voices\hr\` and the cloned-voice samples in `logs\`).

## Part 1: Record on a phone

### The room

1. Use a small, quiet room with soft things: curtains, carpet, sofa, cushions, clothes in a cupboard. A big empty room echoes.
2. Switch off the fan and the AC. Close the door and windows.
3. Put phones on silent. No other people talking, no TV, no traffic noise if possible.
4. Record at a quiet time of day.

### The phone

1. Use the phone's voice recorder app. Choose **WAV** if the app offers it, otherwise the **highest quality** setting.
2. Hold the phone or put it on a table **15 to 20 cm** from her mouth (about one hand-span). Keep it at the same distance all the time.
3. Do not cover the microphone with fingers or a case.
4. Do a 5-second test and listen with headphones. If it sounds loud or crackly, move the phone a little further away.

### How to speak

1. Only one person speaks in the recording. No questions from someone else in between.
2. Speak in the same calm, friendly tone she uses on real calls with candidates.
3. Normal speed. Natural pauses are fine. Do not read like a robot.
4. Start with 2 seconds of silence, then speak, then 2 seconds of silence at the end.
5. If she makes a mistake, pause, and say the whole sentence again. We can cut the bad part.

### Recording 1: English, 30 to 60 seconds (needed now)

She can read this script, or say similar words in her own way:

> Assalam-o-Alaikum, this is the HR team from AIMS Technologies. You applied for the Business Sales Executive position, and I am calling to invite you for an interview. It is a walk-in interview at our office, any day from Monday to Saturday, between four and eleven in the evening. The starting salary is fifty thousand rupees per month, and bonuses and increments are discussed in the interview. Please bring your CNIC and a copy of your CV. Our Faisalabad office is on Main ChenOne Road, in Regent Mall, on the first floor. If you have any questions about the job, the timings or the office, please ask me. Would Monday at six PM work for you? Thank you for your time, and have a good day.

(About 120 words, about 50 seconds.)

### Recording 2: Urdu, 20 to 30 seconds (for the future)

Today the cloned voice speaks English only. A later model may speak Urdu, so record a short Urdu sample now.
She can talk naturally in Urdu about the job, the interview and the office timings, the same way she talks to candidates.
Save it as a separate file.

### Name the files

- English: `hr_english_<date>.wav` (for example `hr_english_2026-12-24.wav`)
- Urdu: `hr_urdu_<date>.wav`

If the phone saves `.m4a`, that is fine; keep the original file as it is.

## Part 2: Make reference.wav

A developer does this part on the office PC.

1. Copy the files into `S:\Yousaf\aimsbot-voice-agent\hr-voice-agent\voices\hr\`.
2. Listen once and write down where the best 20 to 30 seconds start and end (in seconds). Choose a part with clear speech, no mistakes, no noise.
3. Open PowerShell in the project folder and run:

   ```powershell
   cd S:\Yousaf\aimsbot-voice-agent\hr-voice-agent
   C:\Users\Operations\aimsbot-voice-envs\agent\Scripts\python voice_tools\prepare_reference.py voices\hr\hr_english_2026-12-24.wav --start 5 --end 32
   ```

   The arguments:

   | Argument | Meaning |
   |---|---|
   | first value (needed) | The recording file |
   | `--start` | Where the clip starts, in seconds (default 0) |
   | `--end` | Where the clip ends, in seconds (default: end of the file) |
   | `--out` | Output file (default `voices/hr/reference.wav`) |

   It needs `ffmpeg` installed. It removes hum, reduces steady noise, evens out the volume, cuts your stretch, and trims silence at both ends.

   **This overwrites the old `reference.wav`.** Copy the old one to `reference_old.wav` first if you want to keep it.

4. Read what it prints:
   - `seconds`: length of the clip. 20 to 30 is best.
   - `snr_db`: how much louder the speech is than the background. 30 or more is good.
   - `clipped`: should be 0 or close to 0.
   - "No problems found." is what we want.

5. Fix any warnings:

   | Warning | What to do |
   |---|---|
   | Under 10 seconds | Choose a longer stretch (20 to 30 s). |
   | Over 35 seconds | Choose a shorter stretch. Most models use only the first 10 to 30 s. |
   | Background noise (under 25 dB) | Try a quieter part of the recording. If none is clean, record again (Part 1). |
   | Clipping | The recording was too loud. Record again with the phone a bit further away. |

   The script cannot check for a second voice. Listen to `reference.wav` once and make sure only she speaks.

6. Write `voices\hr\reference.txt`: the **exact words** spoken in `reference.wav`, word for word, in English, in one line.
   - Listen to the clip and type what she says, including repeated words.
   - Do not copy the script if she changed some words. The text must match the audio.
   - `voice_tools\analyze_reference.py` can transcribe a recording to help, but always check it by ear.

7. Test it:
   - Quick listen on this PC (slow, a few minutes):
     `C:\Users\Operations\aimsbot-voice-envs\clone\Scripts\python voice_tools\clone_preview_cpu.py`
     The samples go to `logs\clone_preview\`.
   - Or run the Colab notebook (see README, "Switch to the cloned voice") and use its optional test cell.

8. Ask the HR person to listen to a sample and agree that it sounds like her before it is used in a demo.
