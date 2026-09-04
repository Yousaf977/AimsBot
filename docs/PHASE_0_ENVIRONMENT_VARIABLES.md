# Phase 0: Environment Variables Inventory

**Total Variables:** 24  
**Required:** 2 (PORT, WHATSAPP_VERIFY_TOKEN)  
**Optional with Fallbacks:** 22  
**Source of Truth:** `.env` file (can be overridden via Admin Panel for runtime-editable vars)

---

## ENVIRONMENT VARIABLES BY CATEGORY

### Server Configuration (2 vars)
| Variable | Default | Required | Used By | Notes |
|----------|---------|----------|---------|-------|
| `PORT` | 3000 | No | server.js:21 | Express server port |
| `AIMSBOT_DB_PATH` | `backend/data/aimsbot.db` | No | db/index.js:15 | Test isolation & custom paths |

### Authentication & Security (4 vars)
| Variable | Default | Required | Used By | Sensitivity |
|----------|---------|----------|---------|-------------|
| `ADMIN_USERNAME` | "admin" | No | adminAuth.js | Basic auth user (mutable in .env) |
| `ADMIN_PASSWORD` | "change-this-password" | No | adminAuth.js | Basic auth password (EXPOSED in .env.example) |
| `WHATSAPP_VERIFY_TOKEN` | "change-this-verify-token" | **YES** | db/index.js (seeded to config table) | Meta webhook verify token |
| `META_APP_SECRET` | Empty | **YES** for production | webhook.js:20 | HMAC signature verification (NEVER log) |

### Meta WhatsApp Configuration (8 vars - per-office seeds)

These populate the `offices` table on first boot; afterward, edited from Admin Panel.

| Variable | Default | Office | Used By | Notes |
|----------|---------|--------|---------|-------|
| `FAISALABAD_PHONE_NUMBER_ID` | Empty | Faisalabad | whatsapp.js | Meta WhatsApp Cloud API |
| `FAISALABAD_ACCESS_TOKEN` | Empty | Faisalabad | whatsapp.js | SENSITIVE: API credential |
| `LAHORE_PHONE_NUMBER_ID` | Empty | Lahore | whatsapp.js | Meta WhatsApp Cloud API |
| `LAHORE_ACCESS_TOKEN` | Empty | Lahore | whatsapp.js | SENSITIVE: API credential |
| `ISLAMABAD_PHONE_NUMBER_ID` | Empty | Islamabad | whatsapp.js | Meta WhatsApp Cloud API |
| `ISLAMABAD_ACCESS_TOKEN` | Empty | Islamabad | whatsapp.js | SENSITIVE: API credential |
| `META_GRAPH_API_VERSION` | "v18.0" | N/A | whatsapp.js | API version string |

### Google Sheets & Drive (6 vars)

Used for auto-syncing leads to Google Sheets + uploading media to Drive.

| Variable | Default | Required | Used By | Sensitivity |
|----------|---------|----------|---------|-------------|
| `GOOGLE_SERVICE_ACCOUNT_KEY_FILE` | "./service-account.json" | If not GOOGLE_SERVICE_ACCOUNT_JSON | googleSheets.js, googleDrive.js | Path to JSON key file |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | Empty | If not KEY_FILE | googleAuth.js | Inline JSON key (alternative) |
| `GOOGLE_SPREADSHEET_ID` | Empty | No (optional) | googleSheets.js | Google Sheets ID for lead sync |
| `GOOGLE_DRIVE_FOLDER_ID` | Empty | No (optional) | googleDrive.js | DEPRECATED (per-office now in DB) |
| `GOOGLE_OAUTH_CLIENT_ID` | Empty | No | googleOAuth.js | OAuth 2.0 Client ID |
| `GOOGLE_OAUTH_CLIENT_SECRET` | Empty | No | googleOAuth.js | SENSITIVE: OAuth client secret |

### Google OAuth (1 var)
| Variable | Default | Required | Used By | Notes |
|----------|---------|----------|---------|-------|
| `GOOGLE_OAUTH_REDIRECT_URI` | "http://localhost:3000/api/google-oauth/callback" | No | googleOAuth.js | Must match Google Cloud Console config |

### Frontend Configuration (1 var)
| Variable | Default | Required | Used By | Notes |
|----------|---------|----------|---------|-------|
| `FRONTEND_URL` | Empty (blank) | No | server.js, used for redirects | Vite dev server URL (leave blank for prod build) |

### LLM & AI (2 vars)
| Variable | Default | Required | Used By | Notes |
|----------|---------|----------|---------|-------|
| `GROQ_API_KEY` | Empty | No | llm.js | SENSITIVE: API key for Groq LLM |
| `GROQ_MODEL` | "llama-3.3-70b-versatile" | No | llm.js | Model name for question answering |

### Application URLs (1 var)
| Variable | Default | Required | Used By | Notes |
|----------|---------|----------|---------|-------|
| `PUBLIC_BASE_URL` | Empty | No (fallback to window.location.origin) | QR codes, media uploads | Used in CV Database QR encoding + Messenger media URLs |

---

## SENSITIVE VARIABLES (Never Log or Expose)

1. **`META_APP_SECRET`** → Used for HMAC signature verification
2. **`ADMIN_PASSWORD`** → Basic auth password
3. **`*_ACCESS_TOKEN`** (Faisalabad/Lahore/Islamabad) → Meta API credentials
4. **`GOOGLE_SERVICE_ACCOUNT_JSON`** → Contains full service account key
5. **`GOOGLE_OAUTH_CLIENT_SECRET`** → OAuth client secret
6. **`GROQ_API_KEY`** → LLM API key

**Security Note:** These should NEVER be:
- Logged to console
- Printed in error messages
- Committed to git
- Visible in network traffic (use HTTPS)
- Exposed in frontend code

---

## RUNTIME-EDITABLE CONFIGURATION

These variables can be changed from the Admin Panel after initial boot:

| Variable | Storage | Edit Location | Impact |
|----------|---------|---|---|
| `WHATSAPP_VERIFY_TOKEN` | config table (verify_token) | Admin Panel → Office Settings | Immediate |
| `*_PHONE_NUMBER_ID` | offices table | Admin Panel → Office Settings | Immediate |
| `*_ACCESS_TOKEN` | offices table | Admin Panel → Office Settings | Immediate |
| `GOOGLE_SPREADSHEET_ID` | config table (spreadsheet_id) | Admin Panel → Google Integration | Immediate |
| `GOOGLE_DRIVE_FOLDER_ID` | Per-office in offices table | Admin Panel → Office Settings | Immediate |
| `MESSENGER_PAGE_ID` | config table | Admin Panel → Social Integrations | Immediate |
| `MESSENGER_PAGE_ACCESS_TOKEN` | config table | Admin Panel → Social Integrations | Immediate |
| `INSTAGRAM_BUSINESS_ACCOUNT_ID` | config table | Admin Panel → Social Integrations | Immediate |
| `INSTAGRAM_ACCESS_TOKEN` | config table | Admin Panel → Social Integrations | Immediate |

**Pattern:** Initial .env values seed the database on first boot; thereafter the database is the source of truth.

---

## VARIABLE USAGE MAPPING

### By File (Backend)

| File | Variables Used |
|------|---|
| `server.js` | PORT, FRONTEND_URL |
| `db/index.js` | AIMSBOT_DB_PATH, all FAISALABAD/LAHORE/ISLAMABAD_*, WHATSAPP_VERIFY_TOKEN, GOOGLE_SPREADSHEET_ID, GOOGLE_DRIVE_FOLDER_ID |
| `services/whatsapp.js` | META_GRAPH_API_VERSION (+ DB runtime values) |
| `services/googleSheets.js` | GOOGLE_SERVICE_ACCOUNT_KEY_FILE, GOOGLE_SERVICE_ACCOUNT_JSON |
| `services/googleDrive.js` | GOOGLE_SERVICE_ACCOUNT_KEY_FILE, GOOGLE_SERVICE_ACCOUNT_JSON |
| `services/googleAuth.js` | GOOGLE_SERVICE_ACCOUNT_KEY_FILE, GOOGLE_SERVICE_ACCOUNT_JSON, GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET |
| `services/googleOAuth.js` | GOOGLE_OAUTH_REDIRECT_URI, FRONTEND_URL |
| `services/llm.js` | GROQ_API_KEY, GROQ_MODEL |
| `routes/webhook.js` | META_APP_SECRET |
| `routes/adminAuth.js` | ADMIN_USERNAME, ADMIN_PASSWORD |

### By Feature (Frontend)

| Feature | Variables Used |
|---------|---|
| CV Database QR codes | PUBLIC_BASE_URL |
| Messenger/Instagram media | PUBLIC_BASE_URL |
| Webhook configuration | META_APP_SECRET (display masked), PUBLIC_BASE_URL |

---

## MISSING / UNUSED VARIABLES

### Potentially Unused
- None identified yet (to be verified in detailed Phase 1 analysis)

### Should Exist But Don't
- `LOG_LEVEL` → No structured logging implemented
- `NODE_ENV` → Not checked anywhere (no dev vs prod distinction)
- `DATABASE_BACKUP_PATH` → No backup mechanism in code
- `RATE_LIMIT_REQUESTS_PER_MINUTE` → Not implemented (only login throttle)
- `MAX_FILE_UPLOAD_SIZE` → Not enforced (relies on Express limit)
- `WEBHOOK_TIMEOUT_MS` → Not configurable

---

## BEST PRACTICES COMPLIANCE

✅ **Using .env for configuration** – Yes  
✅ **.env not committed to git** – Yes (.gitignore present)  
✅ **Example file (.env.example) provided** – Yes  
✅ **Sensitive values not logged** – Mostly Yes, some risk in error handling  
⚠️ **ADMIN_PASSWORD exposed in .env.example** – Should use placeholder only  
⚠️ **No validation of required vars on startup** – Server boots even if critical vars missing  
❌ **No structured logging with redaction** – Uses console.log/console.error  
❌ **No rotation/expiry mechanism** – Static secrets, no refresh strategy  

---

## DEPLOYMENT CHECKLIST

Before going live:

- [ ] Set all `*_PHONE_NUMBER_ID` and `*_ACCESS_TOKEN` values
- [ ] Set `META_APP_SECRET` (required for webhook verification)
- [ ] Change `ADMIN_USERNAME` and `ADMIN_PASSWORD`
- [ ] Set `WHATSAPP_VERIFY_TOKEN` to a random string
- [ ] Configure `GOOGLE_SERVICE_ACCOUNT_JSON` (or upload key file)
- [ ] Set `GOOGLE_SPREADSHEET_ID` (if using Sheets sync)
- [ ] Set `PUBLIC_BASE_URL` to production domain (not ngrok)
- [ ] Set `GROQ_API_KEY` (if using LLM)
- [ ] Verify all variables in running server (monitor startup logs)

---

## END OF ENVIRONMENT VARIABLES INVENTORY

