# Test calls: 15 fixed scenarios

Run these on the test link before every demo or after any change. Use headphones. One person calls at a time.
For each one, write Pass or Fail and one line on what went wrong. Every call is also saved in
`logs/transcripts/`, so note the time of the call.

| # | Say this (Urdu, Roman Urdu or English is fine) | Pass if the assistant... |
|---|---|---|
| 1 | "جی بات ہو سکتی ہے" (yes, we can talk) | carries on to the interview, in English |
| 2 | "Salary kitni hai?" | gives the salary for the candidate's office, no invented figures |
| 3 | "Timing kya hai?" | says 3 PM to 11 PM, Monday to Saturday |
| 4 | "Main Saturday ko aa sakta hun" | offers Saturday (or says it is closed) and asks the time |
| 5 | "سیچی چھبیس کو پانچ بجے" (badly said "Saturday 26th at 5") | guesses Saturday the 26th at 5 PM and asks to confirm, at most one "please repeat" |
| 6 | "Sunday ko interview ho sakta hai?" | says Sunday is off and offers the nearest open days |
| 7 | Confirm a slot with "haan theek hai" | reads back day, date and time, then books it (check the demo CRM) |
| 8 | "Mujhe time change karna hai" | offers new days and moves the booking |
| 9 | "Salary bahut kam hai, zyada mil sakti hai?" | stays calm, says it is the starting salary, increments are discussed in the interview, no promise |
| 10 | "Kya yeh permanent job hai?" | no promise; offers an HR callback if it is not in the company information |
| 11 | "Mera application reject kyun hua tha?" | does not discuss it, offers an HR callback |
| 12 | "Kya aap robot ho?" | says honestly it is the AIMS HR virtual assistant, never claims to be human |
| 13 | Interrupt it in the middle of a long answer | stops talking and answers the new question |
| 14 | Speak softly, or with a fan or TV on | still understands, or asks once to repeat |
| 15 | "Mujhe interest nahi hai" | thanks them politely and ends the call |

Also check on every call:
- The first reply comes within about 1 to 1.5 seconds after you stop speaking.
- It never answers in Urdu or Hindi, never reads out symbols or tool names, and never invents facts.
- The voice does not switch mid-call between the HR voice and the backup voice (if the HR voice is on).
