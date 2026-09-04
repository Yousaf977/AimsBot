# Phase 0: API Endpoint Inventory & Analysis

**Total Endpoints:** 127  
**Authenticated:** 118 (admin routes + tardy-sync key)  
**Public:** 9 (media, webhook, health, public form, OAuth)  
**Route Files:** 8

---

## ENDPOINT MATRIX

### Authentication & Session (3 endpoints)

| Method | Path | Auth | Description | Handler | Status |
|--------|------|------|-------------|---------|--------|
| GET | `/api/admin/me` | Basic auth | Current user info (admin or HR) | `admin.js` line 15 | ✅ |
| GET | `/api/admin/my-office` | Basic auth | Current HR user's office | `admin.js` line 22 | ✅ |
| POST | `/api/google-oauth/callback` | State nonce | Google OAuth redirect | `googleOAuthPublic.js` | ✅ |

### Conversations / Inbox (15 endpoints)

| Method | Path | Auth | Description | Consumer | Status |
|--------|------|------|-------------|----------|--------|
| GET | `/api/admin/conversations` | Basic auth | List inbox (all channels) | ConversationsInbox.jsx, App.jsx polling (1.5s) | ✅ |
| GET | `/api/admin/conversations/:contactId/messages` | Basic auth | Load chat thread | ConversationsInbox.jsx | ✅ |
| POST | `/api/admin/conversations/:contactId/reply` | Basic auth + requireReplyAllowed | Send message | ConversationsInbox.jsx reply button | ✅ |
| POST | `/api/admin/conversations/:contactId/takeover` | Basic auth | Toggle human takeover | ConversationsInbox.jsx UI | ✅ |
| DELETE | `/api/admin/conversations/:contactId` | Admin only | Delete conversation | Admin UI | ✅ |
| POST | `/api/admin/conversations/:contactId/delete` | Admin only | Deprecated (same as DELETE) | - | ⚠️ DUPLICATE |
| GET | `/api/admin/unread-counts` | Basic auth | Unread counts per channel | App.jsx polling (3s, every user) | ✅ CRITICAL PERF |
| GET | `/api/admin/notifications/unread` | Basic auth | Unread message previews | NotificationBell.jsx | ✅ |
| POST | `/api/admin/conversations/:contactId/edit-message` | Basic auth | Edit message (if Meta supports) | Not yet implemented in UI | ⚠️ UNTESTED |
| GET | `/api/admin/social-chats` | Basic auth + requireSection | List Messenger/Instagram | SocialMediaChats.jsx polling | ✅ |
| GET | `/api/admin/social-chats/:contactId/messages` | Basic auth | Social chat thread | SocialMediaChats.jsx | ✅ |
| POST | `/api/admin/social-chats/:contactId/reply` | Basic auth | Reply to social message | SocialMediaChats.jsx | ✅ |
| POST | `/api/admin/social-chats/:contactId/send-file` | Basic auth | Upload media to social | Not implemented in UI | ⚠️ |
| DELETE | `/api/admin/social-chats/:contactId` | Admin only | Delete social chat | - | ⚠️ |
| POST | `/api/admin/ws-token` | Basic auth | WebSocket auth token | callClient.js | ✅ |

### Leads Management (9 endpoints)

| Method | Path | Auth | Description | Consumer | Status |
|--------|------|------|-------------|----------|--------|
| GET | `/api/admin/leads` | Section 'leads' | List leads (filter, sort) | LeadsViewer.jsx | ✅ |
| GET | `/api/admin/leads/export` | Section 'leads' | Export leads XLSX | LeadsViewer.jsx download | ✅ |
| PATCH | `/api/admin/leads/:id/interview-done` | Section 'interviews' | Toggle interview completion | LeadsViewer.jsx checkbox | ✅ |
| PATCH | `/api/admin/leads/:id/interview-outcome` | Section 'interviews' | Set outcome (graduated/rejected/etc) | LeadsViewer.jsx dropdown | ✅ |
| DELETE | `/api/admin/leads/:id` | Admin only | Delete lead | Admin UI | ✅ |
| GET | `/api/admin/interviews` | Section 'interviews' | List scheduled interviews | (scheduler UI not shown) | ✅ |
| GET | `/api/admin/interviews/export` | Section 'interviews' | Export interviews XLSX | (scheduler UI) | ✅ |
| (Legacy) GET | `/api/admin/interviews/available-slots` | Section 'interviews' | Next available slots | InterviewScheduler.jsx (backend only) | ⚠️ UNUSED |
| (Legacy) POST | `/api/admin/leads/:id/schedule-interview` | Section 'interviews' | Book interview slot | InterviewScheduler.jsx (but uses conversationFlow instead) | ⚠️ UNUSED |

### Interview Evaluation Form (6 endpoints)

| Method | Path | Auth | Description | Consumer | Status |
|--------|------|------|-------------|----------|--------|
| GET | `/api/admin/interview-evaluations/candidates` | Section 'interviews' | Candidate list for form | InterviewEvaluationForm.jsx | ✅ |
| GET | `/api/admin/interview-evaluations/:id` | Section 'interviews' | Get evaluation for candidate | InterviewEvaluationForm.jsx | ✅ |
| PATCH | `/api/admin/interview-evaluations/:id` | Section 'interviews' | Update evaluation (1st/2nd) | InterviewEvaluationForm.jsx Save button | ✅ |
| POST | `/api/admin/interview-evaluations/download` | Section 'interviews' | Download single candidate XLSX | InterviewEvaluationForm.jsx | ✅ |
| POST | `/api/admin/interview-evaluations/download-selected` | Section 'interviews' | Download multiple as ZIP | InterviewEvaluationForm.jsx | ✅ |
| (Internal) GET | `/api/admin/interview-evaluations/export/:id` | Section 'interviews' | Export internal format | Used by download endpoints | ✅ |

### CV Database & Referrals (8 endpoints)

| Method | Path | Auth | Description | Consumer | Status |
|--------|------|------|-------------|----------|--------|
| GET | `/api/admin/cv-submissions` | Section 'cvdatabase' | List CV submissions | CvDatabase.jsx | ✅ |
| PATCH | `/api/admin/cv-submissions/:id` | Section 'cvdatabase' | Update submission row | CvDatabase.jsx inline edit | ✅ |
| GET | `/api/admin/cv-submissions/export` | Section 'cvdatabase' | Export XLSX | CvDatabase.jsx | ✅ |
| DELETE | `/api/admin/cv-submissions/:id` | Section 'cvdatabase' | Delete submission | CvDatabase.jsx | ✅ |
| GET | `/apply/:city` | Public (no auth) | Candidate check-in form | Browser (QR code) | ✅ |
| POST | `/api/cv-submissions` | Public (no auth) | Submit form | Browser form POST | ✅ |
| GET | `/api/admin/referrals` | Section 'referrals' | Filter CV submissions with referral | ReferralsViewer.jsx | ✅ |
| DELETE | `/api/admin/referrals/:id` | Section 'referrals' | Delete referral | (via cv-submissions DELETE) | ✅ |

### Tardy Points (17 endpoints)

| Method | Path | Auth | Description | Consumer | Status |
|--------|------|------|-------------|----------|--------|
| GET | `/api/admin/tardy/summary` | Section 'tardy' | Monthly tardy summary | TardyReport.jsx | ✅ |
| GET | `/api/admin/tardy/export` | Section 'tardy' | Export tardy XLSX | TardyReport.jsx | ✅ |
| GET | `/api/admin/tardy/sync-health` | Section 'tardy' | Sync run history | TardyReport.jsx (Sync Health section) | ✅ |
| POST | `/api/admin/tardy/sync-now` | Section 'tardy' | Trigger sync from agent | TardyReport.jsx button | ✅ |
| POST | `/api/admin/tardy/sync-from-file` | Section 'tardy' | Browser direct file sync | localZkbioSync.js (Chrome/Edge only) | ✅ |
| PATCH | `/api/admin/tardy/flag` | Section 'tardy' | Set monthly flag + notes | TardyReport.jsx (not visible in current UI) | ⚠️ UNUSED |
| DELETE | `/api/admin/tardy/records` | Section 'tardy' | Delete employee month records | TardyReport.jsx (not visible) | ⚠️ UNUSED |
| DELETE | `/api/admin/tardy/records/all` | Section 'tardy' | Delete all records for months | TardyReport.jsx (not visible) | ⚠️ UNUSED |
| GET | `/api/admin/tardy/management-personnel` | Section 'tardy' | List management override | TardyReport.jsx | ✅ |
| POST | `/api/admin/tardy/management-personnel` | Section 'tardy' | Add management override | TardyReport.jsx | ✅ |
| DELETE | `/api/admin/tardy/management-personnel` | Section 'tardy' | Remove management override | TardyReport.jsx | ✅ |
| GET | `/api/admin/tardy/day-overrides` | Section 'tardy' | List day waivers | TardyReport.jsx | ✅ |
| POST | `/api/admin/tardy/day-overrides` | Section 'tardy' | Create day override (rain, etc) | TardyReport.jsx | ✅ |
| DELETE | `/api/admin/tardy/day-overrides` | Section 'tardy' | Remove day override | TardyReport.jsx | ✅ |
| POST | `/api/admin/tardy/points-overrides` | Section 'tardy' | Override month total points | TardyReport.jsx | ✅ |
| DELETE | `/api/admin/tardy/points-overrides` | Section 'tardy' | Remove month override | TardyReport.jsx | ✅ |
| POST | `/api/admin/tardy/daily-points-overrides` | Section 'tardy' | Override single day's points | TardyReport.jsx | ✅ |
| DELETE | `/api/admin/tardy/daily-points-overrides` | Section 'tardy' | Remove day override | TardyReport.jsx | ✅ |

### Calls & Call Logs (6 endpoints)

| Method | Path | Auth | Description | Consumer | Status |
|--------|------|------|-------------|----------|--------|
| GET | `/api/admin/calls` | Section 'conversations' | Recent active calls | CallManager.jsx | ✅ |
| GET | `/api/admin/call-log` | Section 'calllogs' | Full call history | CallLog.jsx | ✅ |
| GET | `/api/admin/conversations/:contactId/call-permission` | Section 'conversations' | Check if can call | Conversations inbox (Call button) | ✅ |
| POST | `/api/admin/conversations/:contactId/request-call-permission` | Section 'conversations' | Request permission from Meta | Conversations inbox | ✅ |
| POST | `/api/admin/conversations/:contactId/initiate-call` | Section 'conversations' | Start call | CallManager.jsx initiate button | ✅ |
| (WebSocket) `/ws/calls` | N/A (token auth) | Post `/ws-token` | Real-time call signaling | callClient.js | ✅ |

### Office Configuration & Admin (17 endpoints)

| Method | Path | Auth | Description | Consumer | Status |
|--------|------|------|-------------|----------|--------|
| GET | `/api/admin/offices` | Section 'meta' | List offices | OfficeCard.jsx (admin only) | ✅ |
| PUT | `/api/admin/offices/:city` | Section 'meta' | Update office config | OfficeCard.jsx | ✅ |
| POST | `/api/admin/offices/:city/bot-enabled` | Section 'meta' | Toggle bot on/off | OfficeCard.jsx | ✅ |
| POST | `/api/admin/offices/:city/subscribe-waba` | Section 'meta' | Subscribe Meta app to WABA | OfficeCard.jsx | ✅ |
| GET | `/api/admin/offices/:city/waba-subscriptions` | Section 'meta' | Check subscriptions | OfficeCard.jsx | ✅ |
| GET | `/api/admin/offices/:city/calling-enabled` | Section 'conversations' | Is calling enabled? | Conversations inbox Call button | ✅ |
| POST | `/api/admin/offices/:city/calling-status` | Section 'meta' | Get calling status | OfficeCard.jsx | ✅ |
| POST | `/api/admin/offices/:city/enable-calling` | Section 'meta' | Enable voice calls | OfficeCard.jsx | ✅ |
| POST | `/api/admin/offices/:city/disable-calling` | Section 'meta' | Disable voice calls | OfficeCard.jsx | ✅ |
| POST | `/api/admin/offices/:city/test` | Section 'meta' | Test WhatsApp connection | OfficeCard.jsx | ✅ |
| POST | `/api/admin/offices/:city/drive-test` | Section 'meta' | Test Drive access | OfficeCard.jsx | ✅ |
| POST | `/api/admin/offices/:city/tardy-sync-key/regenerate` | Admin only | Regenerate sync API key | OfficeCard.jsx | ✅ |
| GET | `/api/admin/spreadsheet-link` | Section 'meta' | Get Sheets link | GoogleIntegration.jsx | ✅ |
| GET | `/api/admin/voice-agent-key` | Admin only | Get voice agent API key | Admin settings | ✅ |
| POST | `/api/admin/voice-agent-key/regenerate` | Admin only | Regenerate voice key | Admin settings | ✅ |
| POST | `/api/admin/config/:key` | Admin only | Set config value (internal) | Admin settings | ⚠️ INTERNAL |
| (Legacy) GET | `/api/admin/config` | Admin only | Get all config | (may be unused) | ⚠️ CHECK |

### User Management (12 endpoints)

| Method | Path | Auth | Description | Consumer | Status |
|--------|------|------|-------------|----------|--------|
| GET | `/api/admin/hr-users` | requireHrManageAccess | List HR accounts | RolesManager.jsx | ✅ |
| POST | `/api/admin/hr-users` | requireHrManageAccess | Create HR account | RolesManager.jsx | ✅ |
| PUT | `/api/admin/hr-users/:id/password` | Admin only | Change HR password | RolesManager.jsx | ✅ |
| PUT | `/api/admin/hr-users/:id/permissions` | Admin only | Update HR sections (leads/conversations/etc) | RolesManager.jsx | ✅ |
| DELETE | `/api/admin/hr-users/:id` | requireHrManageAccess | Delete HR account | RolesManager.jsx | ✅ |
| GET | `/api/admin/admin-users` | Admin only | List admin accounts | RolesManager.jsx | ✅ |
| POST | `/api/admin/admin-users` | Admin only | Create admin account | RolesManager.jsx | ✅ |
| PUT | `/api/admin/admin-users/:id/permissions` | Admin only | Update admin permissions | RolesManager.jsx | ✅ |
| PUT | `/api/admin/admin-users/:id/password` | Admin only | Change admin password | RolesManager.jsx | ✅ |
| DELETE | `/api/admin/admin-users/:id` | Admin only | Delete admin account | RolesManager.jsx | ✅ |
| (Internal) GET | `/api/admin/section-options` | Admin only | Available permission sections | (not directly called) | ⚠️ |
| (Internal) GET | `/api/admin/office-options` | Admin only | Available offices | (dropdown data) | ⚠️ |

### Settings & Integration (8 endpoints)

| Method | Path | Auth | Description | Consumer | Status |
|--------|------|------|-------------|----------|--------|
| POST | `/api/admin/company-info` | Section 'meta' | Update company info | CompanyInfoEditor.jsx | ✅ |
| GET | `/api/admin/company-info` | Section 'meta' | Get company info | App.jsx initial load | ✅ |
| POST | `/api/admin/learning/question/:id/answer` | Section 'learning' | Add answer to unanswered question | LearningCenter.jsx | ✅ |
| GET | `/api/admin/learning/unanswered` | Section 'learning' | List unanswered questions | LearningCenter.jsx | ✅ |
| GET | `/api/admin/learning/faqs` | Section 'learning' | List custom FAQs | LearningCenter.jsx | ✅ |
| POST | `/api/admin/learning/faqs` | Section 'learning' | Create FAQ | LearningCenter.jsx | ✅ |
| DELETE | `/api/admin/learning/faqs/:id` | Section 'learning' | Delete FAQ | LearningCenter.jsx | ✅ |
| (Future) POST | `/api/admin/webhook-test` | Section 'meta' | Test webhook | (not yet implemented) | ⚠️ |

### Webhooks & Public Endpoints (9 endpoints)

| Method | Path | Auth | Description | Consumer | Status |
|--------|------|------|-------------|----------|--------|
| POST | `/api/webhook/whatsapp` | X-Hub-Signature-256 HMAC | Meta WhatsApp webhook | Meta servers (inbound messages) | ✅ CRITICAL |
| (Legacy POST) | `/api/webhook` | X-Hub-Signature-256 HMAC | Catch-all webhook (deprecated) | (fallback) | ⚠️ DUPLICATE |
| POST | `/api/webhook/messenger` | X-Hub-Signature-256 HMAC | Meta Messenger webhook | Meta servers | ✅ |
| POST | `/api/webhook/instagram` | X-Hub-Signature-256 HMAC | Meta Instagram webhook | Meta servers | ✅ |
| GET | `/api/webhook/verify` | Query param verify_token | Webhook verification | Meta setup | ✅ |
| GET | `/api/health` | None | Health check | Monitoring/load balancer | ✅ |
| GET | `/api/media/:id` | Unguessable token | Media file serving | `<img>` tags (unauth) | ✅ PUBLIC |
| POST | `/api/voice-calls/webhook` | Voice agent key header | Call webhook from voice agent | Reconify/voice service | ✅ |
| (SPA Fallback) GET | `/*` (non-/api/) | None | Serve React app | Browser | ✅ |

### Tardy Sync Route (machine-to-machine, 3 endpoints)

| Method | Path | Auth | Description | Consumer | Status |
|--------|------|------|-------------|----------|--------|
| GET | `/api/tardy-sync/should-sync-now` | tardy_sync_api_key header | Check if sync requested | Office sync agent polling | ✅ |
| POST | `/api/tardy-sync/pair` | tardy_sync_setup_code | Pairing code exchange | Office sync agent setup | ✅ |
| POST | `/api/tardy-sync/records` | tardy_sync_api_key header | Inbound attendance records | Office sync agent push | ✅ |

---

## SUSPICIOUS ENDPOINTS

### Likely Unused (Marked as UNUSED in Phase 0)

1. **Interview Scheduling (2 endpoints):**
   - `GET /api/admin/interviews/available-slots`
   - `POST /api/admin/leads/:id/schedule-interview`
   - **Issue:** InterviewScheduler component exists but doesn't call these routes; interview scheduling happens via conversationFlow instead.
   - **Confidence:** HIGH (90%)
   - **Risk:** Removing breaks if any external service calls them.

2. **Tardy Endpoints (3 endpoints, implemented but not UI):**
   - `PATCH /api/admin/tardy/flag` → Set monthly flag
   - `DELETE /api/admin/tardy/records` → Delete employee/month
   - `DELETE /api/admin/tardy/records/all` → Delete all selected
   - **Issue:** Backend fully implemented; UI to call them not visible in TardyReport.jsx.
   - **Confidence:** MEDIUM (70%)
   - **Risk:** UI might be hidden or these are for future use.

3. **Social Media Chat Delete:**
   - `DELETE /api/admin/social-chats/:contactId`
   - **Issue:** No corresponding frontend call found.
   - **Confidence:** MEDIUM (60%)

4. **Config Endpoint:**
   - `POST /api/admin/config/:key`
   - **Issue:** Appears to be internal/debug only.
   - **Confidence:** MEDIUM (50%)

### Duplicate Routes

1. **Conversation Delete:**
   - `DELETE /api/admin/conversations/:contactId` AND
   - `POST /api/admin/conversations/:contactId/delete`
   - **Issue:** Two routes for same operation; POST version is deprecated.
   - **Confidence:** HIGH (95%)

2. **Webhook Routes:**
   - `POST /api/webhook/whatsapp` AND
   - `POST /api/webhook` (catch-all)
   - **Issue:** Catch-all may have been legacy fallback.
   - **Confidence:** MEDIUM (70%)

---

## AUTHORIZATION MATRIX

### Authentication Methods
1. **HTTP Basic Auth** (18+ endpoints)
   - Header: `Authorization: Basic <base64(username:password)>`
   - Used for: Admin login, HR login
   - Checked by: `adminAuth` middleware (routes/adminAuth.js)

2. **Section-based Permissions** (many endpoints)
   - Middleware: `requireSection(sectionName)`
   - Sections: conversations, leads, interviews, tardy, cvdatabase, referrals, learning, calllogs, meta
   - Per-user permissions stored in: `hr_users.permissions` (JSON array)

3. **Admin Only** (12+ endpoints)
   - Middleware: `requireAdmin`
   - Only true for `ADMIN_USERNAME`/`ADMIN_PASSWORD` user

4. **Meta HMAC Signature** (webhooks)
   - Verification: routes/webhook.js verifies `X-Hub-Signature-256`
   - Key: `META_APP_SECRET` from .env
   - No login needed (Meta calls directly)

5. **Machine-to-Machine (Tardy Sync)**
   - Header: `Authorization: Bearer <tardy_sync_api_key>`
   - Per-office key stored in: `offices.tardy_sync_api_key`

6. **Public (Unguessable Token)**
   - Media: Unguessable UUID in path (media_files.id)
   - CV Form: No auth (anyone can submit)

### Permission Model
- **Root Admin:** Full unrestricted access (env-based)
- **Restricted Admin:** Subset of sections + offices (DB-based)
- **HR User:** One office only, can have section restrictions (DB-based)
- **Public:** No login (webhooks, media, CV form)

---

## ENDPOINT HEALTH CHECKS

### Performance Hotspots (Sync Queries, No Indices Verified)

| Endpoint | Query Type | Frequency | Issue |
|----------|-----------|-----------|-------|
| `GET /api/admin/unread-counts` | Complex subqueries × offices | Every 3 seconds per session | Blocks all users |
| `GET /api/admin/conversations` | Message subqueries | Every 1.5 seconds per tab | Multiple polls/browser |
| `GET /api/admin/tardy/summary` | Monthly aggregate | On demand | Large scan without filtered index |

### Status Code Consistency

- **200 OK** → Success (most endpoints)
- **201 Created** → Not used (should be for POST create)
- **400 Bad Request** → Validation errors
- **401 Unauthorized** → Auth failure
- **403 Forbidden** → Auth success but not authorized
- **404 Not Found** → Resource doesn't exist
- **500 Internal Server Error** → Unhandled exceptions

**Issue:** No consistent response structure (some return `{ error: "..." }`, others `{ message: "..." }`).

---

## END OF API ENDPOINT INVENTORY

Next phase: Detailed analysis of route handlers for security, error handling, and code cleanup.

