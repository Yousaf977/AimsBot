# Aims Technologies — Multi-Office WhatsApp Recruitment Bot

Full-stack recruitment chatbot for Aims Technologies, connected to 3 WhatsApp
Business Cloud API numbers (Faisalabad, Lahore, Islamabad), with an admin
dashboard, Google Sheets/Drive integration, and a Groq-powered knowledge-base
answerer.

```
aimsbot/
  backend/    Node.js + Express API, SQLite state, WhatsApp/Sheets/Drive/Groq integrations
  frontend/   React (Vite) admin dashboard
```

## 1. How it's built

- **Backend**: Express, one shared webhook endpoint (`/api/webhook/whatsapp`)
  that routes every inbound message to the correct office by looking up
  `entry[].changes[].value.metadata.phone_number_id` in the payload.
- **State store**: Node's built-in `node:sqlite` (requires Node ≥22.5, no
  native build toolchain needed — this was substituted for
  `better-sqlite3`/Firestore specifically to avoid requiring Python/C++
  build tools or a GCP project just to run the app locally). Conversation
  state, office credentials, editable company info, and a local leads cache
  all live in `backend/data/aimsbot.db`.
- **Google Sheets/Drive**: `googleapis` with a service account (headless,
  no OAuth browser flow).
- **LLM**: Groq `llama-3.3-70b-versatile`, used only for (a) answering
  free-form Aims-related questions from the knowledge base and (b) a
  secondary abuse/tone check alongside a local bad-words list.
- **Frontend**: React + Vite, plain CSS, HTTP Basic Auth against the backend.

## 2. Setup

### Backend

```bash
cd backend
npm install
cp .env.example .env      # then fill in values (see below)
npm run dev                # http://localhost:3000
```

### Frontend

```bash
cd frontend
npm install
npm run dev                 # http://localhost:5173, proxies /api to :3000
```

For a single deployed process, `npm run build` in `frontend/` and the
backend will serve `frontend/dist` automatically (see `server.js`).

### Required credentials (fill into `backend/.env` or the Admin Panel)

1. **Meta WhatsApp Cloud API** — for each of the 3 offices, a Phone Number
   ID + permanent Access Token from the Meta Developer Console (all 3 can
   share one Meta App/WABA, or be separate apps — both work). Enter these
   either as env vars on first boot, or directly in the Admin Panel's
   "Meta WhatsApp" tab (which is the source of truth after boot).
2. **Webhook** — in the Meta Developer Console, set the callback URL to
   `https://<your-domain>/api/webhook/whatsapp` and the Verify Token to
   whatever is set in the Admin Panel's "Webhook" tab (defaults to the
   `.env` value on first boot). This one endpoint serves all 3 numbers.
3. **Google Service Account** — create one in a GCP project, enable the
   Sheets and Drive APIs, download the JSON key to
   `backend/service-account.json` (or paste the JSON into
   `GOOGLE_SERVICE_ACCOUNT_JSON`), then **share your Google Sheet and Drive
   folder with the service account's `...@...iam.gserviceaccount.com`
   email** (Editor access) — this step is easy to miss and is the most
   common cause of a failed "Test Connection". The Admin Panel's "Sign in
   with Google" button (below) can do this sharing step for you.
3b. **(Optional) Google OAuth Client, for "Sign in with Google"** — the
   Google Integration tab has a "Sign in with Google" button that lets you
   pick your Spreadsheet/Drive folder from a list instead of pasting IDs,
   and auto-shares your pick with the service account above. To enable it:
   in Google Cloud Console → APIs & Services → Credentials, create an OAuth
   2.0 Client ID (Web application), add
   `http://localhost:3000/api/google-oauth/callback` to its Authorized
   redirect URIs, then set `GOOGLE_OAUTH_CLIENT_ID` /
   `GOOGLE_OAUTH_CLIENT_SECRET` in `.env`. This is entirely optional — you
   can always paste the Spreadsheet ID and Drive Folder ID manually instead.
4. **Groq API key** — from console.groq.com, set `GROQ_API_KEY`. Without
   it, the bot still runs — free-form questions just always fall back to
   "Sorry, I cannot answer this" instead of being answered from the
   knowledge base.
5. **Admin login** — `ADMIN_USERNAME` / `ADMIN_PASSWORD` in `.env` (simple
   HTTP Basic Auth, per the spec's "keep it simple" instruction).

## 3. What's already verified vs. what you still need to test live

I cannot obtain real Meta WhatsApp access tokens or a real Google service
account on your behalf — those require your Meta Business/Google accounts.
So the split is:

**Verified in this session (offline, no live credentials needed):**
- Backend boots cleanly, DB seeds correctly, all admin API routes respond.
- Frontend builds and its dev server round-trips through to the backend
  (login, 401 on bad auth, authenticated fetch all confirmed working).
- `backend/tests/conversationFlow.test.js` (`npm test` in `backend/`)
  exercises the actual conversation state machine — the same code path the
  real webhook uses — with WhatsApp send, Sheets write, and Drive upload
  calls mocked. It covers 7 of the 9 Section 8 checklist items end-to-end:
  multi-office routing, a full application in 2 different file formats
  (PDF + JPG) with auto-captured `+92...` phone numbers, out-of-scope
  question handling, profanity redirect, no-duplicate-row on repeat
  contact (+ "already applied" nudge), the 2-day inactivity reset with
  "welcome back" messaging, and mid-application free-form question
  answering with a return to the pending field.

**Still requires you to run live, once credentials are in place (checklist
items 2's live Drive link + 7 in Section 8):**
- Sending "Hi" from a real phone to each of the 3 real WhatsApp numbers.
- Confirming a real row + working `HYPERLINK` appears in the real Google
  Sheet after a real CV upload.
- Clicking each "Test Connection" button in the Admin Panel with real
  credentials entered, and confirming the green ✅ badges appear.

I'd suggest working through Section 8 of the original spec directly against
the deployed app once you've entered real credentials — happy to help debug
anything that comes up.

## 4. Notes on a few spec judgment calls

- **Free-form question detection mid-application**: for the email/city/CV
  stages, an incoming message is first checked against the field's own
  format (valid email, 1/2/3 city choice, an attached file) — only if it
  *doesn't* match does it get sent to the Groq classifier as a possible
  free-form question. For the name field (where almost any text is a valid
  answer), a lightweight local check for question-like phrasing (`?`,
  "what/where/kitni/kya…") decides whether to consult the classifier first,
  so real names aren't second-guessed on every message.
- **Explicit second "apply"**: if a candidate has already completed one
  application and deliberately selects "1" again, the bot mentions their
  existing application, then re-asks only city + CV (name/email are
  reused) — this is what allows a genuinely new city selection to produce
  a second Sheet row without ever re-asking for already-known details.
- **CV upload failure**: after 3 attempts (per spec), the application still
  completes with `CV Not Available - Retry Needed` in the Sheet rather than
  leaving the candidate stuck — this seemed truer to "retry ... before
  giving up" than blocking submission entirely.
