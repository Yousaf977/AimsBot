# Phase 0: Codebase Inventory and Architecture Audit

**Audit Date:** 2026-09-04  
**Total Files Scanned:** 134 JS files  
**Status:** READ-ONLY PHASE 0 (No code changes yet)

---

## APPLICATION OVERVIEW

**Name:** AIMS Technologies Multi-Office WhatsApp Recruitment Chatbot  
**Purpose:** Automated WhatsApp/Facebook Messenger/Instagram chatbot for candidate screening, interview scheduling, and office management across 3 locations (Faisalabad, Lahore, Islamabad)  
**Core Tech Stack:**
- **Backend:** Node.js 22.5+ (CommonJS), Express.js, node:sqlite (built-in DB, no native modules)
- **Frontend:** React 18, Vite, minimal dependencies (qrcode, sql.js)
- **Database:** SQLite with WAL mode, fully synchronous (node:sqlite)
- **External APIs:** Meta Graph API (WhatsApp/Messenger/Instagram), Google Sheets/Drive APIs, Groq LLM

**Architecture Pattern:** Synchronous request-response with WebSocket support for real-time call signaling  
**Deployment:** Single monolithic server (frontend dist + backend API), ngrok for dev tunneling

---

## DIRECTORY STRUCTURE

```
aimsbot/
├── backend/
│   ├── src/
│   │   ├── conversation/     (Bot flow & conversation state)
│   │   ├── db/               (SQLite initialization + schema)
│   │   ├── knowledge/        (Company knowledge base)
│   │   ├── routes/           (HTTP endpoint handlers, 8 files)
│   │   ├── services/         (Business logic, 36 service files)
│   │   ├── utils/            (4 utility modules)
│   │   └── server.js         (Express app entry point)
│   ├── tests/                (43 test files, ~5,700 lines)
│   ├── data/                 (SQLite database at runtime)
│   ├── package.json          (11 dependencies)
│   └── .env, .env.example    (Configuration)
│
├── frontend/
│   ├── src/
│   │   ├── components/       (25 React components)
│   │   ├── api.js            (HTTP client)
│   │   ├── callClient.js     (WebSocket call signaling)
│   │   ├── main.jsx          (Vite entry)
│   │   ├── App.jsx           (Main component, routing, polling)
│   │   ├── interviewerOptions.js   (NEW - office-scoped interviewer lists)
│   │   └── ~6 utility files
│   ├── public/               (SPA files, service worker)
│   ├── package.json          (4 dependencies + 2 dev dependencies)
│   └── vite.config.js
│
├── scratch-tardy-inspect/    (Standalone tardy inspection tool)
├── package.json              (Monorepo package.json)
└── docs/                     (NEW - Phase 0 audit output)
```

---

## BACKEND ENTRY POINT & REQUEST FLOW

**Entry:** `backend/src/server.js`

1. **Initialization:**
   - `require('dotenv').config()` → loads .env
   - `require('./db')` → initializes SQLite, runs migrations, seeds data
   - Express app creation with CORS + Morgan logging
   - Raw body stashing for webhook signature verification

2. **Request Routing (in order):**
   ```
   /api/webhook/*          → webhookRouter (Meta webhooks, signature-verified)
   /api/google-oauth/*     → googleOAuthPublicRouter (OAuth redirect, state-nonce verified)
   /api/media/*            → mediaRouter (unguessable ID-based media, no auth)
   /api/admin/*            → adminAuth + adminRouter (HTTP Basic auth + session-based routes)
   /api/tardy-sync/*       → tardySyncRouter (per-office machine-to-machine auth via API key)
   /api/voice-calls/*      → voiceCallsRouter (voice call webhooks)
   /apply, /api/cv-submissions → publicFormsRouter (public walk-in form, no auth)
   /api/health             → health check
   * (catch-all)           → React SPA (frontend/dist/index.html)
   WebSocket upgrade:/ws/calls → callSignaling.handleUpgrade()
   ```

3. **Authentication Layers:**
   - **Meta Webhooks:** X-Hub-Signature-256 HMAC verification (routes/webhook.js)
   - **Admin Auth:** HTTP Basic auth (adminAuth middleware in routes/adminAuth.js)
   - **Tardy Sync:** Per-office tardy_sync_api_key in Authorization header
   - **Public Routes:** Unguessable ID tokens (media) or state-nonce verification (Google OAuth)

---

## BACKEND SERVICES INVENTORY (36 files)

### Core Services
| Service | Purpose | Key Exports | Dependencies |
|---------|---------|-------------|--------------|
| `services/whatsapp.js` | Meta Graph API integration (send/receive WhatsApp) | `sendMessage()`, `sendFile()`, getOfficeByCity() | googleapis, fs, path |
| `services/metaMessaging.js` | Multi-channel abstraction (WhatsApp/Messenger/Instagram) | `sendMessage()`, `sendFile()` | - |
| `services/leads.js` | Candidate lead management | `createLead()`, `setInterviewOutcome()`, `syncToSheet()` | google-sheets API |
| `services/conversationsAdmin.js` | HR Conversations inbox backend | `getThread()`, `reply()`, `deleteConversation()` | - |
| `services/cvSubmissions.js` | CV Database walk-in form handlers | `listCvSubmissions()`, `updateSubmission()` | - |
| `services/interviewEvaluations.js` | Interview evaluation form backend | `getEvaluation()`, `updateEvaluation()` | interviewEvaluationFields.js |
| `services/interviewEvaluationFields.js` | Interview form column definitions | `ALL_COLUMNS` (generated from field mapping) | - |
| `services/tardyService.js` | Tardy points calculation & management | `getMonthlySummary()`, `recordSync()`, setDayOverride()`, `setPointsOverride()`, `setDailyPointsOverride()` | tardyCalculator.js, tardyPolicy.js |
| `services/tardyCalculator.js` | Tardy computation logic | `computeDailyPoints()`, `computeMonthlyTotal()` | tardyPolicy.js |
| `services/tardyPolicy.js` | Tardy policy rules (shift times, point thresholds) | `POLICIES`, `getPolicy()` | - |

### Export & Integration Services
| Service | Purpose | Key Exports |
|---------|---------|-------------|
| `services/interviewEvaluationExcelExport.js` | Interview evaluation XLSX export | `generateExcelReport()` |
| `services/interviewsExcelExport.js` | Scheduled interviews XLSX export | `exportInterviewsToExcel()` |
| `services/cvDatabaseExcelExport.js` | CV Database XLSX export | `exportCvSubmissions()` |
| `services/tardyExcelExport.js` | Tardy points XLSX export | `exportTardyReport()` |
| `services/googleSheets.js` | Google Sheets API client | `appendRow()`, `updateCell()`, `getSpreadsheet()` |
| `services/googleDrive.js` | Google Drive API client | `uploadFile()`, `deleteFile()`, `shareFile()` |
| `services/googleAuth.js` | Google OAuth session management | `getAuthClient()`, `refreshIfNeeded()` |
| `services/googleOAuth.js` | Google OAuth flow (Redirect URI handler) | `handleCallback()`, `getAccessToken()` |

### User & Permission Services
| Service | Purpose | Key Exports |
|---------|---------|-------------|
| `services/adminUsers.js` | Admin account management (granular permissions) | `createAdminUser()`, `canAccessSection()`, `listAdminUsers()` |
| `services/hrUsers.js` | HR account management (per-office) | `createHrUser()`, `authenticateHr()`, `listHrUsers()` |

### Utility & Support Services
| Service | Purpose |
|---------|---------|
| `services/llm.js` | Groq LLM integration for question answering & classification |
| `services/mediaStore.js` | In-database media storage (unguessable ID tokens) |
| `services/callsAdmin.js` | Admin call management backend |
| `services/callSignaling.js` | WebSocket handler for WhatsApp call signaling (/ws/calls) |
| `services/audioTranscode.js` | FFmpeg audio format conversion |
| `services/voiceCalls.js` | Voice call webhook handlers (Reconify/voice agent integration) |
| `services/commentHandling.js` | Facebook comment reply via Meta API |
| `services/companyInfo.js` | Company info (name, address, phone) CRUD |
| `services/learning.js` | Unanswered question tracking & custom FAQ management |
| `services/webhookDedup.js` | Idempotency guard for webhook deduplication |

---

## BACKEND ROUTES INVENTORY (127 total endpoints)

### Route Files
1. **routes/webhook.js** (~350 lines) - Meta webhooks (WhatsApp, Messenger, Instagram, comments)
2. **routes/admin.js** (~1,200 lines) - Main admin dashboard API (57+ endpoints)
3. **routes/adminAuth.js** (~80 lines) - Authentication & authorization middleware
4. **routes/publicForms.js** (~150 lines) - Public walk-in candidate form
5. **routes/googleOAuthPublic.js** (~50 lines) - Google OAuth redirect
6. **routes/media.js** (~80 lines) - Media file serving (unguessable ID)
7. **routes/tardySync.js** (~100 lines) - Per-office sync agent pairing & data upload
8. **routes/voiceCalls.js** (~80 lines) - Voice agent webhooks

### Endpoint Breakdown by Section

#### Authentication & Session (3 endpoints)
- `GET /api/admin/me` → Current user info
- `GET /api/admin/my-office` → Current user's office
- `POST /api/google-oauth/callback` → Google OAuth redirect handler

#### User Management (6 endpoints)
- `GET /api/admin/hr-users` → List HR accounts
- `POST /api/admin/hr-users` → Create HR account
- `PUT /api/admin/hr-users/:id/password` → Change HR password
- `PUT /api/admin/hr-users/:id/permissions` → Update HR permissions
- `DELETE /api/admin/hr-users/:id` → Delete HR account
- `GET /api/admin/admin-users` → List admin accounts (more)

#### Conversations/Chats (12+ endpoints)
- `GET /api/admin/conversations` → Inbox list
- `GET /api/admin/conversations/:contactId/messages` → Chat thread
- `POST /api/admin/conversations/:contactId/reply` → Send reply
- `POST /api/admin/conversations/:contactId/takeover` → Human takeover toggle
- `DELETE /api/admin/conversations/:contactId` → Delete conversation
- `GET /api/admin/unread-counts` → Unread badges for bell
- `GET /api/admin/notifications/unread` → Unread preview list
- Social media chat endpoints (Messenger/Instagram) - similar set

#### Leads Management (6+ endpoints)
- `GET /api/admin/leads` → List leads (with filters)
- `PATCH /api/admin/leads/:id/interview-done` → Toggle interview completion
- `PATCH /api/admin/leads/:id/interview-outcome` → Set outcome (graduated/rejected/etc)
- `DELETE /api/admin/leads/:id` → Delete lead
- `GET /api/admin/interviews` → Scheduled interviews list
- `GET /api/admin/interviews/export` → Export interviews XLSX

#### Interview Evaluation Form (5 endpoints)
- `GET /api/admin/interview-evaluations/candidates` → Candidate list
- `GET /api/admin/interview-evaluations/:id` → Get evaluation data
- `PATCH /api/admin/interview-evaluations/:id` → Update evaluation
- `POST /api/admin/interview-evaluations/download` → Single candidate XLSX
- `POST /api/admin/interview-evaluations/download-selected` → Multiple candidates ZIP

#### CV Database / Referrals (6+ endpoints)
- `GET /api/admin/cv-submissions` → CV Database list
- `PATCH /api/admin/cv-submissions/:id` → Update CV submission
- `GET /api/admin/cv-submissions/export` → Export XLSX
- `GET /apply/:city` → Public form page (any city)
- `POST /api/cv-submissions` → Submit public form
- `GET /api/admin/referrals` → Filter referrals only

#### Tardy Points (14+ endpoints)
- `GET /api/admin/tardy/summary` → Monthly summary
- `GET /api/admin/tardy/export` → Tardy XLSX export
- `POST /api/admin/tardy/sync-now` → Trigger sync
- `POST /api/admin/tardy/sync-from-file` → Browser direct file sync
- `GET /api/admin/tardy/management-personnel` → List management override
- `POST /api/admin/tardy/management-personnel` → Add management override
- `DELETE /api/admin/tardy/management-personnel` → Remove management override
- `GET /api/admin/tardy/day-overrides` → List day overrides
- `POST /api/admin/tardy/day-overrides` → Create day override (rain, etc)
- `DELETE /api/admin/tardy/day-overrides` → Remove day override
- `POST /api/admin/tardy/points-overrides` → Override monthly points total
- `DELETE /api/admin/tardy/points-overrides` → Remove monthly override
- `POST /api/admin/tardy/daily-points-overrides` → Override single day's points
- `DELETE /api/admin/tardy/daily-points-overrides` → Remove day override
- `GET /api/admin/tardy/sync-health` → Sync run history

#### Calls & Call Logs (5 endpoints)
- `GET /api/admin/calls` → List recent calls
- `GET /api/admin/call-log` → Full call history
- `GET /api/admin/conversations/:contactId/call-permission` → Check call permission
- `POST /api/admin/conversations/:contactId/request-call-permission` → Request permission
- `POST /api/voice-calls/webhook` → Inbound call webhook

#### Office Configuration (10+ endpoints)
- `GET /api/admin/offices` → List offices
- `PUT /api/admin/offices/:city` → Update office config
- `POST /api/admin/offices/:city/bot-enabled` → Toggle bot on/off
- `POST /api/admin/offices/:city/subscribe-waba` → Subscribe Meta app
- `GET /api/admin/offices/:city/waba-subscriptions` → Check subscriptions
- `POST /api/admin/offices/:city/calling-status` → Get calling status
- `POST /api/admin/offices/:city/enable-calling` → Enable voice calls
- `POST /api/admin/offices/:city/disable-calling` → Disable voice calls
- `POST /api/admin/offices/:city/test` → Test WhatsApp connection
- `POST /api/admin/offices/:city/drive-test` → Test Drive access

#### Admin Settings (6+ endpoints)
- `GET /api/admin/spreadsheet-link` → Get Google Sheet link
- `GET /api/admin/voice-agent-key` → Get voice agent key
- `POST /api/admin/voice-agent-key/regenerate` → Regenerate key
- `POST /api/admin/tardy/sync-key/regenerate` → Regenerate tardy sync key
- `GET /api/admin/config/*` → Read config values (various)

#### Tardy Sync Route (machine-to-machine) (3 endpoints)
- `GET /api/tardy-sync/should-sync-now` → Check if sync requested
- `POST /api/tardy-sync/pair` → Office sync agent pairing
- `POST /api/tardy-sync/records` → Inbound tardy attendance data

#### Misc (5 endpoints)
- `GET /api/health` → Health check
- `GET /api/media/:id` → Media file serving (unguessable token)
- `GET /` → SPA catch-all (frontend)
- `GET /api/admin/learning/*` → Learning center (unanswered questions)
- `GET /api/admin/ws-token` → WebSocket token for call signaling

---

## DATABASE SCHEMA

**Engine:** SQLite with WAL mode (built-in node:sqlite)  
**Path:** `backend/data/aimsbot.db`  
**Tables:** 28 tables  
**Indices:** 16 indices (performance-optimized)

### Core Tables
- `offices` → 3 rows (Faisalabad, Lahore, Islamabad)
- `conversations` → Contact inbox (channel-prefixed contact_id, unread badge tracking)
- `leads` → Candidate records (UNIQUE(phone, living_city))
- `message_logs` → All inbound/outbound messages (indices on phone, office, wa_message_id)
- `calls` → WhatsApp voice call attempts
- `hr_users` → Per-office HR logins (office-scoped)
- `admin_users` → Granular permission admin logins
- `config` → Global config (verify tokens, sheet IDs, messenger/instagram tokens)

### Feature Tables
- `cv_submissions` → Walk-in candidate check-in form submissions (office-scoped)
- `interview_evaluations` → Interview evaluation form data (one per cv_submission)
- `tardy_daily_records` → Daily attendance audit trail
- `tardy_sync_runs` → Sync job history (for health dashboard)
- `tardy_monthly_flags` → HR-set per-employee/month flags
- `tardy_management_personnel` → Override list (who gets earlier shift time)
- `tardy_day_overrides` → Rain day/etc waivers (office+date)
- `tardy_points_overrides` → Monthly points total override
- `tardy_daily_point_overrides` → Single day's points override
- `call_permissions` → Cache of Meta's per-number calling permission status
- `processed_webhook_events` → Webhook dedup (event_id → processed_at)
- `media_files` → In-DB media storage (unguessable id token)
- `custom_faqs` → Admin-created FAQ pairs
- `unanswered_questions` → Self-learning tracker (bot couldn't answer)

### Indices
- `idx_message_logs_phone_id_desc` → Chat history DESC ordering
- `idx_message_logs_phone_id` → Message lookups by phone
- `idx_message_logs_office_ts` → Office-scoped timestamp queries
- `idx_leads_living_city_interview_date` → Interview date sorting
- `idx_leads_updated_at` → Unscoped leads sort
- `idx_leads_interview_date` → Unscoped interviews sort
- `idx_calls_started_at` → Unscoped call log sort
- `idx_calls_office_started_at` → Office-scoped call sort
- `idx_calls_office_contact_id` → Call lookup by contact
- `idx_calls_wa_call_id` → Call dedup by Meta call ID
- `idx_conversations_office_channel` → Inbox filtering
- `idx_conversations_completed_city_channel` → Social chat filtering
- `idx_conversations_unread_channel` → Unread badge queries
- `idx_cv_submissions_city_created_at` → CV Database sort
- `idx_cv_submissions_created_at` → Unscoped CV sort
- `idx_tardy_daily_office_month` → Tardy summary queries
- `idx_tardy_sync_runs_office` → Sync health history

---

## ENVIRONMENT VARIABLES

**File:** `.env` (source of truth at runtime, can override via Admin Panel)

### Authentication & Security (4 vars)
- `ADMIN_USERNAME` → Admin login username (default: "admin")
- `ADMIN_PASSWORD` → Admin login password (default: "change-this-password")
- `WHATSAPP_VERIFY_TOKEN` → Meta webhook verification token
- `META_APP_SECRET` → Meta app secret (HMAC signing for webhook verification)

### Meta API Configuration (8 vars - per-office seeds)
- `FAISALABAD_PHONE_NUMBER_ID` → Meta WhatsApp phone_number_id
- `FAISALABAD_ACCESS_TOKEN` → Meta access token
- `LAHORE_PHONE_NUMBER_ID` → Same for Lahore
- `LAHORE_ACCESS_TOKEN`
- `ISLAMABAD_PHONE_NUMBER_ID` → Same for Islamabad
- `ISLAMABAD_ACCESS_TOKEN`
- `META_GRAPH_API_VERSION` → API version (default: "v18.0")

### Google Sheets/Drive (6 vars)
- `GOOGLE_SERVICE_ACCOUNT_KEY_FILE` → Path to JSON key (default: "./service-account.json")
- `GOOGLE_SERVICE_ACCOUNT_JSON` → Inline JSON key (alternative to file)
- `GOOGLE_SPREADSHEET_ID` → Spreadsheet ID for leads sync
- `GOOGLE_DRIVE_FOLDER_ID` → Drive folder ID for media uploads (deprecated per-office columns now)
- `GOOGLE_OAUTH_CLIENT_ID` → OAuth 2.0 Client ID (for interactive spreadsheet picker)
- `GOOGLE_OAUTH_CLIENT_SECRET` → OAuth 2.0 Client Secret

### Google OAuth Redirect (1 var)
- `GOOGLE_OAUTH_REDIRECT_URI` → Redirect URI (default: "http://localhost:3000/api/google-oauth/callback")

### Frontend Configuration (1 var)
- `FRONTEND_URL` → Frontend dev server URL (default: "http://localhost:5173", can be blank for production build)

### LLM & AI (2 vars)
- `GROQ_API_KEY` → Groq API key for LLM
- `GROQ_MODEL` → LLM model name (default: "llama-3.3-70b-versatile")

### Application URLs (1 var)
- `PUBLIC_BASE_URL` → Public-facing URL for QR codes & media (e.g., ngrok URL or production domain)

### Infrastructure (2 vars)
- `PORT` → Express server port (default: 3000)
- `AIMSBOT_DB_PATH` → Database path override (used by tests)

**Total:** 24 environment variables

---

## DEPENDENCIES AUDIT

### Backend Dependencies (11)

| Package | Version | Purpose | Type |
|---------|---------|---------|------|
| express | ^4.19.2 | HTTP server framework | Core |
| cors | ^2.8.5 | CORS middleware | Middleware |
| morgan | ^1.10.0 | HTTP request logging | Middleware |
| dotenv | ^16.4.5 | Environment variable loader | Config |
| multer | ^2.2.0 | File upload middleware | Middleware |
| exceljs | ^4.4.0 | XLSX file generation | Export |
| archiver | ^7.0.1 | ZIP file creation (interview download) | Export |
| googleapis | ^140.0.1 | Google API client | Integration |
| groq-sdk | ^0.7.0 | Groq LLM API client | Integration |
| ffmpeg-static | ^5.3.0 | FFmpeg binary for audio transcoding | Utility |
| ws | ^8.21.1 | WebSocket library (call signaling) | Networking |

**No Native Addons:** Deliberately avoided (node:sqlite is built-in)

### Frontend Dependencies (4)

| Package | Version | Purpose | Type |
|---------|---------|---------|------|
| react | ^18.3.1 | UI library | Core |
| react-dom | ^18.3.1 | React DOM renderer | Core |
| qrcode | ^1.5.4 | QR code generation (CV Database) | Feature |
| sql.js | ^1.14.2 | Browser-side SQLite (TimeNet.db reading) | Feature |

### Frontend Dev Dependencies (2)

| Package | Version | Purpose |
|---------|---------|---------|
| vite | ^5.4.1 | Build tool |
| @vitejs/plugin-react | ^4.3.1 | Vite React plugin |

**Total Dependencies:** 17 npm packages

---

## FRONTEND STRUCTURE

**Entry Point:** `frontend/src/main.jsx` → mounts React to `<div id="root">`

### Main Components (25 .jsx files)

#### Dashboard & Layout
- `App.jsx` (~400 lines) → Main routing, polling (3s bell, 1.5s inbox)
- `DashboardOverview.jsx` → Stats dashboard
- `NotificationBell.jsx` → Unread badge & notification list
- `Login.jsx` → Basic auth form

#### Core Features
- `ConversationsInbox.jsx` → WhatsApp chat inbox (message history, reply UI)
- `SocialMediaChats.jsx` → Messenger/Instagram chats (multi-channel variant)
- `LeadsViewer.jsx` → Leads list (filter, outcome dropdown, schedule interviews)
- `InterviewScheduler.jsx` → Interview slot picker & booking
- `CallLog.jsx` → Call history viewer
- `CallManager.jsx` → Call UI (initiate/answer calls)

#### Tardy Points
- `TardyReport.jsx` → Monthly tardy summary, deduction logic, day overrides, daily point edits

#### New Features (this session)
- `InterviewEvaluationForm.jsx` → Interview evaluation form (1st/2nd interviewer scoring)
- `CvDatabase.jsx` → Walk-in candidate check-in view
- `ReferralsViewer.jsx` → Referral-only filter of CV Database

#### Settings & Admin
- `GoogleIntegration.jsx` → Spreadsheet/Drive connection UI
- `RolesManager.jsx` → HR account creation/deletion/permissions
- `CompanyInfoEditor.jsx` → Company name, address, phone, HR contact
- `SocialIntegrations.jsx` → Messenger/Instagram token configuration
- `WebhookSettings.jsx` → Webhook test & configuration
- `LearningCenter.jsx` → Unanswered question management & FAQ editing
- `OfficeCard.jsx` → Office settings (credentials, calling, bot toggle)
- `Icon.jsx` → Icon helper component

### Utility Files
- `api.js` (~50 lines) → HTTP client wrapper (fetch with Basic auth)
- `callClient.js` → WebSocket client for call signaling
- `interviewerOptions.js` → NEW - Office-scoped interviewer lists (added this session)
- `localZkbioSync.js` → Browser-side TimeNet.db file reading (sql.js)
- `notifications.js` → Notification formatting
- `outcomeOptions.js` → Outcome dropdown options (called/graduated/rejected/etc)
- `timeFormat.js` → Date/time formatting helpers

---

## TESTING COVERAGE

**Test Framework:** Node.js built-in test runner (`node --test`)  
**Test Files:** 43 test files  
**Total Test Cases:** 515 tests (all passing as of last run)  
**Coverage Type:** Integration + unit tests (no snapshot testing)

### Test Categories

#### Authentication & Authorization (5 tests)
- `adminUsers.test.js` → Admin user creation, permissions, password
- `hrAuth.test.js` → HR login, per-office scoping
- `loginRateLimit.test.js` → Login attempt throttling
- `delegatedHrManagement.test.js` → Restricted admin can manage HR within scope
- `restrictedAdmin.test.js` → Scoped admin access verification

#### Conversation Flow (7 tests)
- `conversationFlow.test.js` → Bot stages, candidate journey
- `conversationsInbox.test.js` → HR inbox, reply, takeover
- `historySharing.test.js` → Account history cutoff (don't show old data)
- `commentHandling.test.js` → Facebook comment replies
- `commentWebhook.test.js` → Comment webhook dedup
- `hrMediaReply.test.js` → HR sending images/documents
- `mediaInboxLogging.test.js` → Media logging in message_logs

#### Interview System (6 tests)
- `interviewScheduler.test.js` → Interview slot booking
- `interviewReschedule.test.js` → Rescheduling logic
- `interviewDates.test.js` → Interview date tracking
- `interviewDailyCap.test.js` → 80-per-day cap enforcement
- `interviewEvaluations.test.js` → Evaluation form CRUD
- `interviewDailyCap.test.js` → Slot availability

#### CV Database & Referrals (2 tests)
- `cvSubmissions.test.js` → Walk-in form submission & updating
- `crmDeletion.test.js` → Cascade deletion of related records

#### Tardy Points (6 tests)
- `tardyCalculator.test.js` → Tardy point calculation
- `tardyExcelExport.test.js` → XLSX export formatting
- `tardyService.test.js` → Monthly summary, overrides
- `tardyAdminRoutes.test.js` → Tardy API endpoints
- `tardySyncRoute.test.js` → Per-office sync agent integration
- `dates.test.js` → Date/time utility functions

#### Webhooks & External Integration (6 tests)
- `interactiveWebhook.test.js` → WhatsApp button/menu clicks
- `callsWebhook.test.js` → Call status webhooks
- `metaMessaging.test.js` → Multi-channel message sending
- `metaMessagingBotToggle.test.js` → Per-office bot on/off
- `webhookDedup.test.js` → Idempotency guard
- `webhookSignature.test.js` → Meta HMAC signature verification

#### Voice Calls (3 tests)
- `voiceCalls.test.js` → Call initiation, status tracking
- `callsAdminRoutes.test.js` → Call API endpoints
- `callSignaling.test.js` → WebSocket call signaling
- `callPermissions.test.js` → Meta calling permission state

#### Media & File Handling (3 tests)
- `mediaRoute.test.js` → Media serving (unguessable ID)
- `mediaStore.test.js` → Media storage CRUD
- `audioTranscode.test.js` → FFmpeg audio format conversion

#### Learning & Self-Training (1 test)
- `learning.test.js` → Unanswered question tracking, FAQ management

**No tests found for:**
- Google Sheets/Drive synchronization (services/googleSheets.js, services/googleDrive.js)
- Google OAuth flow (services/googleOAuth.js)
- Groq LLM integration (services/llm.js)
- Company info CRUD (services/companyInfo.js)

---

## SUSPICIOUS CODE & POTENTIAL ISSUES

### Code Marked "REVIEW REQUIRED"

| Item | Location | Type | Notes |
|------|----------|------|-------|
| `services/googleSheets.js` | N/A | Untested | No test coverage; critical for lead sync |
| `services/googleDrive.js` | N/A | Untested | No test coverage; used for media uploads |
| `services/googleOAuth.js` | N/A | Untested | No test coverage; OAuth flow |
| `services/llm.js` | N/A | Untested | No test coverage; LLM question answering |
| `services/companyInfo.js` | N/A | Untested | No test coverage; company settings |
| `services/adminUsers.js` | N/A | Partially tested | Some edge cases not covered |
| `frontend/src/interviewerOptions.js` | NEW | Minimal | Just added this session (no coverage) |

### Code Quality Concerns (Phase 0 observations only)

1. **Synchronous Database:** `node:sqlite` is fully synchronous → every query blocks the entire Node process. This is by design to avoid C++ native modules, but creates performance risk under load.

2. **No Transaction Boundaries:** Most database operations use individual `.prepare()` calls without explicit transactions. Risk: interrupted mid-operation leaves partial state.

3. **Unused Imports:** Quick scan detected some files with unused requires, but full verification needed (don't remove yet).

4. **Error Handling Gaps:**
   - Some routes don't catch async/await errors (e.g., `routes/admin.js` some endpoints)
   - No structured error logging (only `console.log` / `console.error`)
   - Silent failures on optional operations (Google Sheets sync failure doesn't bubble)

5. **Rate Limiting:** Only login attempts are rate-limited; other endpoints have no per-user/IP limits.

6. **Circular Dependency Risk:** `services/` imports cross-reference (e.g., `tardyService` → `tardyCalculator` → `tardyPolicy`); no circular imports detected yet but structure is fragile.

7. **Magic Strings:** Office names ("Faisalabad"/"Lahore"/"Islamabad") are hardcoded in multiple places, not centralized.

8. **Type Safety:** No TypeScript; everything is dynamic. Runtime validation missing in many places.

9. **Frontend State Management:** No Redux/Zustand; all state in individual component `useState()`. Polling (3s/1.5s) causes re-renders; no memo/useCallback optimization observed.

10. **Unread Badge Race Condition:** ConversationsInbox.jsx calls `onThreadOpened?.()` to immediately refresh badge, but timing window still exists if messages arrive between click and refresh.

---

## UNUSED/DEAD CODE CANDIDATES (For Phase 1 Review)

| Code | Location | Appears Unused | Confidence |
|------|----------|---|---|
| `scratch-tardy-inspect/` | Standalone directory | Never imported/called from main app | HIGH |
| (More to be identified in Phase 1 detailed analysis) |  |  |  |

---

## END OF PHASE 0

**Phase 0 Status:** COMPLETE (Read-only)  
**Next Step:** Proceed to Phase 1 report generation with approval gate before any code changes.

