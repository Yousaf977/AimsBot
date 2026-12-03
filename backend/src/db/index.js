const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const evalFields = require('../services/interviewEvaluationFields');

// Uses Node's built-in node:sqlite (Node >=22.5) instead of a native addon
// like better-sqlite3, specifically to avoid requiring a C++ build
// toolchain/Python on the host machine just to persist conversation state.
const DATA_DIR = path.join(__dirname, '..', '..', 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

// AIMSBOT_DB_PATH lets tests (and anyone running multiple isolated
// instances) point at a throwaway DB file instead of the real one.
const DB_PATH = process.env.AIMSBOT_DB_PATH
  ? path.resolve(process.env.AIMSBOT_DB_PATH)
  : path.join(DATA_DIR, 'aimsbot.db');
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');

db.exec(`
CREATE TABLE IF NOT EXISTS offices (
  city TEXT PRIMARY KEY,
  phone_number_id TEXT,
  access_token TEXT,
  display_name TEXT,
  verified INTEGER DEFAULT 0,
  last_verified_at INTEGER,
  drive_folder_id TEXT
);

CREATE TABLE IF NOT EXISTS config (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS company_info (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS conversations (
  contact_id TEXT PRIMARY KEY,
  channel TEXT NOT NULL DEFAULT 'whatsapp',
  office TEXT,
  stage TEXT NOT NULL DEFAULT 'MAIN_MENU',
  data TEXT NOT NULL DEFAULT '{}',
  application_completed INTEGER NOT NULL DEFAULT 0,
  completed_city TEXT,
  created_at INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS leads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phone TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'whatsapp',
  name TEXT,
  email TEXT,
  living_city TEXT,
  cv_link TEXT,
  cv_upload_attempts INTEGER DEFAULT 0,
  job_applied_for TEXT,
  source_office TEXT,
  notes TEXT,
  sheet_row_number INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(phone, living_city)
);

CREATE TABLE IF NOT EXISTS message_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  office TEXT,
  phone TEXT,
  direction TEXT NOT NULL,
  message TEXT,
  wa_message_id TEXT,
  status TEXT
);

-- Self-learning knowledge gap tracker (see services/learning.js): every
-- free-form question the bot could NOT answer (LLM/keyword fallback both
-- said NOT_RELEVANT) gets logged here so an admin can teach it the answer
-- through the dashboard - a human-reviewed feedback loop rather than fully
-- unsupervised self-training, which would risk the bot learning wrong or
-- deliberately misleading answers straight from candidate messages with no
-- one checking them first.
CREATE TABLE IF NOT EXISTS unanswered_questions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  channel TEXT NOT NULL,
  contact_id TEXT,
  question TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at INTEGER NOT NULL
);

-- Admin-approved question/answer pairs that get merged into the knowledge
-- base (see knowledge/companyKnowledge.js toKnowledgeText + llm.js) so the
-- bot answers them directly next time, without needing a fresh LLM call.
CREATE TABLE IF NOT EXISTS custom_faqs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  question TEXT NOT NULL,
  answer TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- Per-office HR login accounts (see services/hrUsers.js + routes/adminAuth.js).
-- The single ADMIN_USERNAME/ADMIN_PASSWORD env-based account is completely
-- separate and unaffected by this table - it keeps working exactly as
-- before. An HR account here is scoped to exactly one office and only ever
-- sees that office's Dashboard/Conversations/Leads, never anything else.
CREATE TABLE IF NOT EXISTS hr_users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  office TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- Custom, granular-permission admin logins (see services/adminUsers.js +
-- routes/adminAuth.js) - a middle tier between the single root admin (full,
-- unrestricted access) and hr_users (locked to one office, HR-facing tabs
-- only). permissions/offices are JSON arrays so one account can be granted
-- any subset of sections (Conversations/Leads/etc.) and any subset of
-- offices, rather than the all-or-nothing/one-office choices those other two
-- tiers are stuck with. can_reply only matters when "conversations" is in
-- permissions - lets an account view chats without being able to send
-- messages, take over, or place/answer calls.
CREATE TABLE IF NOT EXISTS admin_users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  permissions TEXT NOT NULL,
  offices TEXT NOT NULL,
  can_reply INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

-- Chat media (images/documents seen in the Conversations inbox, both
-- candidate-sent and HR-sent) stored directly in our own DB and served from
-- our own backend (see services/mediaStore.js + the public /api/media route)
-- - deliberately NOT Google Drive, since Drive OAuth is a single shared
-- token that gets invalidated whenever "Sign in with Google" is redone in
-- another environment (local vs VPS), which previously broke chat previews
-- entirely. The id is a random opaque token, not a guessable integer, since
-- this table is served from a public (unauthenticated) route.
CREATE TABLE IF NOT EXISTS media_files (
  id TEXT PRIMARY KEY,
  mime_type TEXT NOT NULL,
  filename TEXT,
  data BLOB NOT NULL,
  created_at INTEGER NOT NULL
);

-- One row per WhatsApp voice call attempt, either direction (see
-- services/callsAdmin.js). wa_call_id is Meta's own call id ("wacid....").
CREATE TABLE IF NOT EXISTS calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  wa_call_id TEXT,
  office TEXT NOT NULL,
  contact_id TEXT NOT NULL,
  direction TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ringing',
  initiated_by_username TEXT,
  started_at INTEGER NOT NULL,
  connected_at INTEGER,
  ended_at INTEGER,
  end_reason TEXT,
  created_at INTEGER NOT NULL
);

-- Per (office, contact) call-permission state. WhatsApp requires explicit
-- user consent before a business can call them (separate from messaging
-- consent) - this caches Meta's permission state locally so the
-- Conversations inbox can show/hide the Call button without an extra Graph
-- API round trip, and so request_log lets us enforce Meta's documented
-- 1-request/24h, 2-requests/7-day limit before even hitting the Graph API.
CREATE TABLE IF NOT EXISTS call_permissions (
  office TEXT NOT NULL,
  contact_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'none',
  is_permanent INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER,
  request_log TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (office, contact_id)
);

-- Persisted webhook dedup (see services/webhookDedup.js) - deliberately a
-- real table, not just an in-memory Set, so a Meta redelivery is still
-- recognized even across a backend restart. Found live: an in-memory-only
-- guard let a redelivered comment webhook (Meta retrying after our ngrok
-- tunnel was briefly down) slip through as "new" once the backend had
-- restarted in between, producing a genuine duplicate public comment reply.
CREATE TABLE IF NOT EXISTS processed_webhook_events (
  event_id TEXT PRIMARY KEY,
  processed_at INTEGER NOT NULL
);
`);

function columnExists(table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
}

// Migration for DBs created before per-office Drive folders existed.
if (!columnExists('offices', 'drive_folder_id')) {
  db.exec('ALTER TABLE offices ADD COLUMN drive_folder_id TEXT;');
}

// Migration for DBs created before per-office WABA IDs were tracked (needed
// to subscribe the app to each WhatsApp Business Account - see
// services/whatsapp.js subscribeAppToWaba).
if (!columnExists('offices', 'waba_id')) {
  db.exec('ALTER TABLE offices ADD COLUMN waba_id TEXT;');
}

// Migration for DBs created before multi-channel (Messenger/Instagram)
// support existed: conversations used to be keyed by `phone` directly since
// only WhatsApp existed; now the key is a channel-prefixed `contact_id` (a
// plain WhatsApp number for the whatsapp channel, `messenger:<psid>` or
// `instagram:<igsid>` for the others) since those platforms don't expose a
// phone number the way WhatsApp does.
if (columnExists('conversations', 'phone') && !columnExists('conversations', 'contact_id')) {
  db.exec('ALTER TABLE conversations RENAME COLUMN phone TO contact_id;');
}
if (!columnExists('conversations', 'channel')) {
  db.exec("ALTER TABLE conversations ADD COLUMN channel TEXT NOT NULL DEFAULT 'whatsapp';");
}
if (!columnExists('leads', 'channel')) {
  db.exec("ALTER TABLE leads ADD COLUMN channel TEXT NOT NULL DEFAULT 'whatsapp';");
}

// Scheduled Interviews (see services/leads.js + routes/admin.js /interviews):
// the walk-in interview date was previously ephemeral message text only
// (see conversation/flowEngine.js nextInterviewDate) - these persist the
// exact same value HR/the candidate were told, plus a done/not-done toggle
// HR controls from the dashboard (never touched by re-syncing a lead, only
// by the explicit toggle route).
if (!columnExists('leads', 'interview_date')) {
  db.exec('ALTER TABLE leads ADD COLUMN interview_date INTEGER;');
}
if (!columnExists('leads', 'interview_done')) {
  db.exec('ALTER TABLE leads ADD COLUMN interview_done INTEGER NOT NULL DEFAULT 0;');
}

// Replaces the plain done/not-done toggle above with a real outcome HR picks
// per candidate: null (no decision yet), 'graduated', or 'rejected'. Also
// synced into the Google Sheet's Notes column (see services/leads.js
// setInterviewOutcome) so the outcome is visible there too, not just on the
// dashboard.
if (!columnExists('leads', 'interview_outcome')) {
  db.exec('ALTER TABLE leads ADD COLUMN interview_outcome TEXT;');
}

// A free-text HR remark per candidate (see the new "Interview Outcomes"
// tab, services/leads.js setHrRemark) - deliberately a SEPARATE column from
// `notes` above, never `notes` itself: `notes` is written by the bot's own
// conversation flow (conversation/flowEngine.js) on every re-upsert of a
// lead, which would silently overwrite anything HR typed there the next
// time that candidate messaged in. This column is only ever touched by the
// one PATCH route HR's remark dropdown/custom text box calls, so it's safe
// from being clobbered by unrelated bot activity. Not synced to the Google
// Sheet (unlike interview_outcome) - purely a dashboard-side note for now.
if (!columnExists('leads', 'hr_remark')) {
  db.exec('ALTER TABLE leads ADD COLUMN hr_remark TEXT;');
}

// Human takeover (Conversations inbox): when set, the bot stops auto-replying
// to this specific contact entirely - a human agent is expected to reply
// manually from the dashboard instead. Defaults to 0 (bot handles everything)
// so this is purely additive and doesn't change behavior for anyone who
// never touches the new inbox.
if (!columnExists('conversations', 'human_takeover')) {
  db.exec('ALTER TABLE conversations ADD COLUMN human_takeover INTEGER NOT NULL DEFAULT 0;');
}

// Set only when the CANDIDATE themselves asked for HR (WhatsApp's "3.
// Interact with HR" option - see flowEngine.js), as opposed to HR manually
// toggling human_takeover on from the dashboard for some other reason -
// lets the Conversations inbox highlight fresh, candidate-initiated
// requests distinctly. Cleared automatically the moment HR opens that
// chat (see services/conversationsAdmin.js getThread).
if (!columnExists('conversations', 'escalation_pending')) {
  db.exec('ALTER TABLE conversations ADD COLUMN escalation_pending INTEGER NOT NULL DEFAULT 0;');
}

// Per-office password for the Conversations inbox (see services/
// conversationsAdmin.js) - lets each office's own HR log into just their
// city's WhatsApp chats without seeing the other two offices', independent
// of the single shared Admin Panel login.
if (!columnExists('offices', 'chat_password')) {
  db.exec('ALTER TABLE offices ADD COLUMN chat_password TEXT;');
}

// Local cache of Meta's per-number calling.status (see services/whatsapp.js
// getCallingSettings/enableCalling) - purely a display/status cache, same
// role as verified/last_verified_at above.
if (!columnExists('offices', 'calling_status')) {
  db.exec("ALTER TABLE offices ADD COLUMN calling_status TEXT DEFAULT 'NOT_SET';");
}
if (!columnExists('offices', 'calling_checked_at')) {
  db.exec('ALTER TABLE offices ADD COLUMN calling_checked_at INTEGER;');
}

// Per-office on/off switch for the bot itself (see routes/webhook.js
// handleWhatsAppPayload) - lets an office's WhatsApp bot be paused without
// touching its saved credentials (phone_number_id/access_token stay intact,
// so re-enabling needs no re-setup). Defaults to on for every existing and
// newly-created office.
if (!columnExists('offices', 'bot_enabled')) {
  db.exec('ALTER TABLE offices ADD COLUMN bot_enabled INTEGER NOT NULL DEFAULT 1;');
}

// WhatsApp-style sent/delivered/read ticks for outbound messages in the
// Conversations inbox (see conversation/state.js logMessage/
// updateMessageStatus) - wa_message_id is Meta's own message id ("wamid...")
// returned when we send, matched back up against the async `statuses`
// webhook field Meta sends as delivery/read events come in.
if (!columnExists('message_logs', 'wa_message_id')) {
  db.exec('ALTER TABLE message_logs ADD COLUMN wa_message_id TEXT;');
}
if (!columnExists('message_logs', 'status')) {
  db.exec('ALTER TABLE message_logs ADD COLUMN status TEXT;');
}
// Meta's own explanation for a 'failed' status (e.g. "Message failed to
// send because more than 24 hours have passed since the customer last
// replied") - previously only the bare status was kept, so a failed send
// showed as an unexplained warning icon with no way to tell WHY without
// server access. Populated from the same `statuses` webhook status already
// updates from (see routes/webhook.js).
if (!columnExists('message_logs', 'status_detail')) {
  db.exec('ALTER TABLE message_logs ADD COLUMN status_detail TEXT;');
}
db.exec('CREATE INDEX IF NOT EXISTS idx_message_logs_wa_message_id ON message_logs(wa_message_id);');

// Performance: this file (node:sqlite - fully synchronous, so every query
// blocks the ENTIRE Node process, every logged-in user, for its whole
// duration - there is no separate DB thread the way better-sqlite3's async
// wrappers or a real client/server DB would have) was missing indices on
// every column its own hottest, most-polled queries actually filter/sort
// by. Worst offender: services/conversationsAdmin.js's CONVERSATION_SELECT
// runs THREE correlated subqueries against message_logs (last message/
// direction/ts, "WHERE phone = ? ORDER BY id DESC LIMIT 1") for EVERY
// conversation row, and the Conversations inbox polls this every 1.5s per
// open tab (frontend/src/components/ConversationsInbox.jsx POLL_MS) while
// the notification bell polls unread counts/previews every 3s for EVERY
// logged-in session regardless of which tab is open (App.jsx) - with no
// index on message_logs.phone, each of those was a full table scan of
// EVERY message ever logged, repeated 3x per row, on every single poll,
// blocking every other simultaneous user's click while it ran. These
// indices turn those into direct lookups instead - purely additive, same
// as every other migration in this file, changes no query's result, only
// how fast SQLite can find the matching rows.
db.exec('CREATE INDEX IF NOT EXISTS idx_message_logs_phone_id ON message_logs(phone, id);');
// Chat message history queries (getThread/getSocialThread) do "WHERE phone = ?
// ORDER BY id DESC LIMIT 300" - without a covering index on (phone, id DESC),
// SQLite must materialize and sort every row, slowing down on large
// message_logs tables. Covers this exact access pattern for instant chat load.
db.exec('CREATE INDEX IF NOT EXISTS idx_message_logs_phone_id_desc ON message_logs(phone, id DESC);');
db.exec('CREATE INDEX IF NOT EXISTS idx_message_logs_office_ts ON message_logs(office, ts);');
db.exec('CREATE INDEX IF NOT EXISTS idx_conversations_office_channel ON conversations(office, channel);');
db.exec('CREATE INDEX IF NOT EXISTS idx_conversations_completed_city_channel ON conversations(completed_city, channel);');
db.exec('CREATE INDEX IF NOT EXISTS idx_leads_phone ON leads(phone);');
db.exec('CREATE INDEX IF NOT EXISTS idx_leads_living_city_interview_date ON leads(living_city, interview_date);');
// Root admin (no office picked - "All offices") gets NO WHERE filter at all
// on these lists, so the composite indices above (which lead with the city
// column) can't help sort the combined 3-office result - SQLite would still
// materialize every row and sort it in memory. These plain single-column
// indices let it walk the index in already-sorted order instead, which is
// exactly the "3 offices' worth of data at once" case reported as slow.
db.exec('CREATE INDEX IF NOT EXISTS idx_leads_updated_at ON leads(updated_at);');
db.exec('CREATE INDEX IF NOT EXISTS idx_leads_interview_date ON leads(interview_date);');
db.exec('CREATE INDEX IF NOT EXISTS idx_calls_office_started_at ON calls(office, started_at);');
db.exec('CREATE INDEX IF NOT EXISTS idx_calls_started_at ON calls(started_at);');
db.exec('CREATE INDEX IF NOT EXISTS idx_calls_office_contact_id ON calls(office, contact_id);');
db.exec('CREATE INDEX IF NOT EXISTS idx_calls_wa_call_id ON calls(wa_call_id);');

// Delegated HR management (see services/adminUsers.js can_manage_hr +
// routes/admin.js): a restricted_admin account can be granted the ability to
// create/delete HR (office) logins, but ONLY within its own permitted
// offices, and ONLY the specific HR accounts it personally created -
// tracked here so the root admin's own directly-created HR accounts (or
// another delegate's) are never touchable by someone else's delegated
// access. Null/'admin' for accounts created before this column existed or
// by the root admin.
if (!columnExists('hr_users', 'created_by')) {
  db.exec('ALTER TABLE hr_users ADD COLUMN created_by TEXT;');
}
if (!columnExists('admin_users', 'can_manage_hr')) {
  db.exec('ALTER TABLE admin_users ADD COLUMN can_manage_hr INTEGER NOT NULL DEFAULT 0;');
}

// Historical-data visibility (see services/hrUsers.js/adminUsers.js
// "shareHistory" + routes/admin.js). NULL (the default, and always true for
// every account that existed before this column) means "no restriction - see
// everything," matching how the system has always behaved. A non-null
// timestamp means this account only sees dashboard stats/conversations/leads
// created AT OR AFTER that moment - set to the account's own creation time
// when whoever created it unchecks "share existing history."
if (!columnExists('hr_users', 'history_cutoff')) {
  db.exec('ALTER TABLE hr_users ADD COLUMN history_cutoff INTEGER;');
}
if (!columnExists('admin_users', 'history_cutoff')) {
  db.exec('ALTER TABLE admin_users ADD COLUMN history_cutoff INTEGER;');
}

// Per-HR-account section restriction (see services/hrUsers.js/routes/admin.js
// requireSection). NULL (the default, and always true for every account that
// existed before this column) means "unrestricted - full access to every HR
// section," matching how HR logins have always behaved. A JSON array means
// this account is limited to exactly those sections - set via the Assign
// Roles "Edit Access" action, so an existing HR login can be given more
// sections or have some removed without recreating the account.
if (!columnExists('hr_users', 'permissions')) {
  db.exec('ALTER TABLE hr_users ADD COLUMN permissions TEXT;');
}

// "Have I even looked at this" (see services/conversationsAdmin.js) - a
// separate concept from escalation_pending, which only means "asked for HR
// and hasn't been REPLIED to yet." unread is set on every inbound message,
// any channel, and clears the moment someone actually opens the thread -
// standard read/unread semantics, driving the sidebar's unread count badges.
if (!columnExists('conversations', 'unread')) {
  db.exec('ALTER TABLE conversations ADD COLUMN unread INTEGER NOT NULL DEFAULT 0;');
}
// Powers the notification bell's 3-second poll (getUnreadCounts/
// listUnreadPreviews in conversationsAdmin.js) - see the performance note
// above idx_message_logs_phone_id.
db.exec('CREATE INDEX IF NOT EXISTS idx_conversations_unread_channel ON conversations(unread, channel);');

// --- Secondary WhatsApp numbers (an office can have MORE than one number) --
// An office normally has exactly one number (offices.phone_number_id/
// access_token). This lets a SECOND (or third...) real WhatsApp number also
// route to that same office's leads/conversations/Sheet - e.g. a second
// line added later, without disturbing the original number or creating a
// fake extra "office". Keyed by its own phone_number_id since that's what
// Meta's webhook identifies it by (see routes/webhook.js
// handleWhatsAppPayload / services/whatsapp.js getOfficeByPhoneNumberId).
db.exec(`
CREATE TABLE IF NOT EXISTS office_secondary_numbers (
  phone_number_id TEXT PRIMARY KEY,
  office TEXT NOT NULL,
  access_token TEXT NOT NULL,
  label TEXT,
  added_at INTEGER NOT NULL
)`);

// Its own WhatsApp Business Account ID - needed to run the same one-time
// "Subscribe App to WABA" step a primary number gets (see offices.waba_id/
// whatsapp.js subscribeAppToWaba) so Meta actually routes real messages to
// our webhook instead of its internal test app. Optional: a number already
// subscribed by hand doesn't need it set here.
if (!columnExists('office_secondary_numbers', 'waba_id')) {
  db.exec('ALTER TABLE office_secondary_numbers ADD COLUMN waba_id TEXT;');
}

// Which number (primary or one of the secondary ones above) a given
// candidate's conversation actually arrived through - NULL means "the
// office's primary number" (true for every conversation before this
// feature existed, and for every office that never gets a second number).
// Set once a conversation's first message arrives via a secondary number,
// and from then on EVERY reply in that thread goes out through that same
// number - replying from a different number than the one a candidate
// messaged would show up as an unrelated contact on their phone, not a
// continuation of the same WhatsApp chat.
if (!columnExists('conversations', 'inbound_phone_number_id')) {
  db.exec('ALTER TABLE conversations ADD COLUMN inbound_phone_number_id TEXT;');
}

// --- Tardy Points Policy module -------------------------------------------
// Deployment model: each office runs its OWN small local "sync agent"
// script on the same PC as ZKBio Time.Net (a separate, standalone project -
// see services/tardySync docs), which reads that office's local TimeNet.db
// directly (a file this centralized server can never reach - it's local to
// a specific office's physical machine) and pushes already-extracted raw
// daily attendance rows here over HTTP. This server is what actually runs
// tardyCalculator.js and stores the full per-day audit trail - see
// services/tardyService.js.

// A random per-office secret the local sync agent authenticates its pushes
// with (see routes/tardySync.js) - this is machine-to-machine auth, entirely
// separate from any HR user's login. Regenerable from the dashboard exactly
// like a WhatsApp access token (see routes/admin.js maskToken).
if (!columnExists('offices', 'tardy_sync_api_key')) {
  db.exec('ALTER TABLE offices ADD COLUMN tardy_sync_api_key TEXT;');
}
// Short-lived one-time pairing code (see POST /offices/:city/tardy-sync-key/
// regenerate and POST /api/tardy-sync/pair) - lets the office PC's sync
// agent fetch its own real tardy_sync_api_key and write it into its own
// local .env automatically, instead of a person copy-pasting the long
// secret by hand. Cleared immediately after a successful pairing (single-
// use), independent of tardy_sync_api_key itself.
if (!columnExists('offices', 'tardy_sync_setup_code')) {
  db.exec('ALTER TABLE offices ADD COLUMN tardy_sync_setup_code TEXT;');
}
if (!columnExists('offices', 'tardy_sync_setup_code_expires_at')) {
  db.exec('ALTER TABLE offices ADD COLUMN tardy_sync_setup_code_expires_at INTEGER;');
}
// Set when HR/admin clicks "Sync Now" in the Tardy Points tab (see
// tardyService.js requestSyncNow/shouldSyncNow, routes/tardySync.js
// GET /should-sync-now) - the paired office PC's own agent polls that route
// on a short interval and, seeing shouldSyncNow: true (this timestamp is
// newer than that office's last recorded tardy_sync_runs.ran_at), runs its
// normal sync cycle early instead of waiting for its full interval. No
// separate "clear" step needed - the next real sync run naturally resolves it.
if (!columnExists('offices', 'tardy_sync_trigger_requested_at')) {
  db.exec('ALTER TABLE offices ADD COLUMN tardy_sync_trigger_requested_at INTEGER;');
}
// Deliberately NOT nested inside the columnExists guard above - offices.city
// rows themselves don't exist yet at this point on a brand-new database
// (seedFromEnv() below is what actually INSERTs Faisalabad/Lahore/Islamabad,
// and it runs AFTER this whole migration block). Backfilling any row with a
// still-NULL key runs on every startup instead - cheap, idempotent, and
// correctly covers both "column just added to an existing DB" and "a brand
// new office row was just seeded with no key of its own yet".
function backfillTardySyncKeys() {
  const officesNeedingKeys = db.prepare('SELECT city FROM offices WHERE tardy_sync_api_key IS NULL').all();
  const setKey = db.prepare('UPDATE offices SET tardy_sync_api_key = ? WHERE city = ?');
  for (const { city } of officesNeedingKeys) {
    setKey.run(crypto.randomBytes(24).toString('hex'), city);
  }
}

// One row per employee/office/day - the full audit trail requirement: every
// number tardyCalculator.js ever produced, not just a final monthly total,
// so "why does this employee have 8 points" can always be traced back to
// specific days without re-deriving anything (see requirement #7 in the
// original spec). UNIQUE(office, employee_id, work_date) + upsert-on-conflict
// (see tardyService.js upsertDailyRecord) is what makes re-running a sync
// for the same day safe - it always overwrites that exact row, never adds a
// second one, so a retried/re-triggered sync can never double-count a day's
// points into the monthly total.
db.exec(`
CREATE TABLE IF NOT EXISTS tardy_daily_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  office TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  employee_name TEXT,
  work_date TEXT NOT NULL,
  scheduled_start_minutes INTEGER,
  actual_punch_minutes INTEGER,
  no_punch INTEGER NOT NULL DEFAULT 0,
  no_punch_reason TEXT,
  minutes_late INTEGER,
  points INTEGER NOT NULL DEFAULT 0,
  synced_at INTEGER NOT NULL,
  UNIQUE(office, employee_id, work_date)
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_tardy_daily_office_month ON tardy_daily_records(office, work_date)');

// Department, for grouping the Excel export the same way HR's existing
// manual report groups it (by department, then employee) - added after the
// table above shipped, so it's a migration rather than part of the CREATE.
if (!columnExists('tardy_daily_records', 'department')) {
  db.exec('ALTER TABLE tardy_daily_records ADD COLUMN department TEXT;');
}

// One row per sync run a local agent reports - powers the "Sync Health"
// section of the dashboard/export (requirement #4): if TimeNet.db was
// locked and some days/employees couldn't be read that run, they show up
// here as unresolved gaps HR can see, rather than being silently treated as
// on-time or simply vanishing.
db.exec(`
CREATE TABLE IF NOT EXISTS tardy_sync_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  office TEXT NOT NULL,
  ran_at INTEGER NOT NULL,
  records_synced INTEGER NOT NULL DEFAULT 0,
  errors TEXT
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_tardy_sync_runs_office ON tardy_sync_runs(office, ran_at)');

// HR-settable manual flag per employee/month (see requirement: "leave a
// flaggedForReview boolean field... in case HR wants to manually flag
// someone later") - deliberately NOT computed by tardyCalculator.js, this
// is purely a human judgment call recorded alongside the automated numbers.
db.exec(`
CREATE TABLE IF NOT EXISTS tardy_monthly_flags (
  office TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  month TEXT NOT NULL,
  flagged INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (office, employee_id, month)
)`);

// HR-editable "this employee counts as Management Personnel" list (per
// office - employee_id/ZKBio emp_pin is only unique within one office's own
// TimeNet.db, same reasoning as tardy_daily_records). Lets HR correct/extend
// who gets the earlier Management shift-start time from the dashboard
// directly, without depending on the per-office sync agent's own
// department-based classification being complete or requiring a redeploy to
// every office PC to fix. Applied as a read-time overlay in
// tardyService.getMonthlySummary (never mutates the raw synced
// tardy_daily_records rows) - added/removed here takes effect retroactively
// on every already-synced day the next time the summary is viewed/exported,
// not just future syncs.
db.exec(`
CREATE TABLE IF NOT EXISTS tardy_management_personnel (
  office TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  employee_name TEXT,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (office, employee_id)
)`);

// HR-settable "rain day" (or any other day-wide circumstance) override: for
// one specific office+day, REPLACES the effective shift-start time for
// everyone with `grace_until_minutes` (minutes since midnight) - per
// explicit instruction, that day then works exactly like a fresh day that
// started at the override time: anyone who punches in at or before it is
// fully on-time, and anyone after it is scored with the EXACT SAME
// minutesLate/points formula as any ordinary day, just measured from this
// new baseline instead of the original schedule (see tardyService.js
// getMonthlySummary's effectiveScheduledStartMinutes). Same read-time-
// overlay pattern as tardy_management_personnel/tardy_monthly_flags - the
// raw tardy_daily_records rows are never touched, so removing an override
// later restores the original computed points with no data loss.
db.exec(`
CREATE TABLE IF NOT EXISTS tardy_day_overrides (
  office TEXT NOT NULL,
  work_date TEXT NOT NULL,
  grace_until_minutes INTEGER NOT NULL,
  reason TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (office, work_date)
)`);

// Company-wide holiday calendar (per explicit instruction: "only sunday is
// off and if there is someday which needs to be off that can be added it
// should imply on all") - deliberately no `office` column at all, unlike
// tardy_day_overrides above: adding ONE row here takes every office off at
// once, since a declared holiday (Eid, a national holiday, etc.) isn't a
// per-office circumstance the way a rain day can be. Used by
// tardyExcelExport.js when marking a day with no attendance record as
// "Absent" - Sunday and any date in this table are the only days that
// don't get that treatment.
db.exec(`
CREATE TABLE IF NOT EXISTS tardy_holidays (
  work_date TEXT PRIMARY KEY,
  reason TEXT,
  added_at INTEGER NOT NULL
)`);

// HR-set classification for one employee's one late-or-absent day - per
// explicit instruction, a dropdown on every flagged day (late arrival OR
// no-punch) letting HR record WHY: informed_late, uninformed_late,
// informed_absent, uninformed_absent, approved_leave, unapproved_leave
// (see services/tardyPolicy.js DAY_CLASSIFICATIONS for the canonical list -
// validated there, not re-declared here). Purely descriptive - does NOT
// change points/minutesLate itself (HR already has tardy_daily_point_overrides
// for that, see above); this is about recording the REASON alongside
// whatever the computed points already are. Same read-time-overlay pattern
// as every other HR-editable table here - the raw tardy_daily_records row
// is never touched.
db.exec(`
CREATE TABLE IF NOT EXISTS tardy_day_classifications (
  office TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  work_date TEXT NOT NULL,
  classification TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (office, employee_id, work_date)
)`);

// HR-editable manual override of an employee's computed tardy POINTS total
// for one specific month - per explicit instruction ("jo sirf points hain
// unhe editable bana do... hr customize ker sakay"). Same read-time-overlay
// pattern as tardy_management_personnel/tardy_monthly_flags/
// tardy_day_overrides above - the raw tardy_daily_records rows are never
// touched, so removing an override later restores the originally computed
// total with no data loss. Applied in tardyService.getMonthlySummary by
// swapping in override_points for that month's contribution to the
// combined total (when several months are selected at once, only the
// overridden month's slice changes - the rest still sum normally), which
// also re-derives deductionDays/deductionLabel/incentiveEligible from the
// adjusted total so they never silently disagree with a manually corrected
// points value.
db.exec(`
CREATE TABLE IF NOT EXISTS tardy_points_overrides (
  office TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  month TEXT NOT NULL,
  override_points INTEGER NOT NULL,
  reason TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (office, employee_id, month)
)`);

// HR-editable manual override of a SINGLE day's tardy points for one
// employee - per explicit instruction ("koi employee ha jiski late arrival
// approved ha uska tardy ni cut kerna to hr manually update kerde points is
// column me se"), i.e. a specific late day that got individually excused,
// as distinct from tardy_points_overrides above (which replaces an entire
// month's TOTAL) and tardy_day_overrides (which waives an ENTIRE OFFICE for
// one day, e.g. a rain day). Same read-time-overlay pattern - never touches
// tardy_daily_records itself, so removing an override restores the
// originally computed value for that day with no data loss. Applied in
// tardyService.getMonthlySummary, which also feeds the corrected value into
// that day's contribution to the monthly total.
db.exec(`
CREATE TABLE IF NOT EXISTS tardy_daily_point_overrides (
  office TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  work_date TEXT NOT NULL,
  override_points INTEGER NOT NULL,
  reason TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (office, employee_id, work_date)
)`);

// Admin Staff attendance (per explicit instruction: some office staff never
// punch ZKBio's biometric device at all, so tardy_daily_records - fed only
// by the per-office sync agent reading TimeNet.db - never has any rows for
// them, meaning they get no tardy points at all today). HR manually enters
// their name/employee ID and daily check-in/check-out for a given office+
// day here; check_in_minutes then flows into the SAME tardy_daily_records
// row (via tardyService.addAdminStaffRecord -> upsertDailyRecord) so their
// points are computed by the exact same tardyCalculator logic as everyone
// else and appear in the normal monthly summary/export alongside
// ZKBio-synced employees. check_out_minutes is kept here only for HR's own
// reference - the points engine has no notion of a checkout time at all
// (see tardyCalculator.js calculateDayRecord, which only ever compares
// scheduledStartMinutes against actualPunchMinutes). UNIQUE(office,
// employee_id, work_date), same re-entry-is-safe reasoning as
// tardy_daily_records itself - editing an existing day always overwrites
// that one row rather than creating a duplicate.
db.exec(`
CREATE TABLE IF NOT EXISTS tardy_admin_staff_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  office TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  employee_name TEXT,
  work_date TEXT NOT NULL,
  scheduled_start_minutes INTEGER NOT NULL,
  check_in_minutes INTEGER,
  check_out_minutes INTEGER,
  added_at INTEGER NOT NULL,
  UNIQUE(office, employee_id, work_date)
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_tardy_admin_staff_office ON tardy_admin_staff_records(office, work_date)');

// --- Microsoft Teams attendance sync (services/teamsSync.js) --------------
// Per explicit instruction: each department's Microsoft Teams group already
// has someone typing daily who's informed/uninformed late or absent, or on
// approved/unapproved leave - this reads those messages automatically via
// Microsoft's own Graph API (app-only, admin-consented once in Azure AD -
// never a per-person Teams login) instead of HR retyping the same thing into
// the classification dropdown by hand. Single-row config (no per-office
// split - one Azure AD app registration covers the whole tenant/company).
db.exec(`
CREATE TABLE IF NOT EXISTS teams_sync_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  tenant_id TEXT,
  client_id TEXT,
  client_secret TEXT,
  enabled INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER
)`);

// Which Teams channel belongs to which office - a department's group chat is
// office-scoped the same way tardy_daily_records is, so messages read from
// one channel only ever affect that one office's employees. One channel
// maps to exactly one office; an office can have several channels (several
// departments, each with its own group).
db.exec(`
CREATE TABLE IF NOT EXISTS teams_channel_mappings (
  channel_id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  team_name TEXT,
  channel_name TEXT,
  office TEXT NOT NULL,
  added_at INTEGER NOT NULL
)`);

// Per-channel read cursor - the Graph timestamp of the newest message this
// sync has already processed, so every poll only asks for what's genuinely
// new instead of rescanning (and re-classifying) the channel's whole
// history each time.
db.exec(`
CREATE TABLE IF NOT EXISTS teams_sync_cursors (
  channel_id TEXT PRIMARY KEY,
  last_message_at TEXT
)`);

// One row per sync run - same "Sync Health" pattern as tardy_sync_runs, so
// HR/IT can see at a glance whether the last poll actually reached Microsoft
// and how many messages it found, not just silently trust it's working.
db.exec(`
CREATE TABLE IF NOT EXISTS teams_sync_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ran_at INTEGER NOT NULL,
  messages_scanned INTEGER NOT NULL DEFAULT 0,
  applied_count INTEGER NOT NULL DEFAULT 0,
  review_count INTEGER NOT NULL DEFAULT 0,
  errors TEXT
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_teams_sync_runs_ran_at ON teams_sync_runs(ran_at)');

// A message the AI read but could NOT confidently turn into "this exact
// employee, this exact day, this exact classification" on its own (name
// didn't clearly match anyone on that office's roster, or no classification
// was mentioned) - held here for HR to resolve by hand rather than silently
// guessed wrong or silently dropped. Resolving/dismissing removes it from
// the queue; nothing here ever auto-applies without either high AI
// confidence (see teamsSync.js CONFIDENCE_THRESHOLD) or an explicit human
// decision.
db.exec(`
CREATE TABLE IF NOT EXISTS teams_pending_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  office TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  channel_name TEXT,
  message_id TEXT NOT NULL,
  message_text TEXT NOT NULL,
  message_from TEXT,
  message_at TEXT NOT NULL,
  ai_name_guess TEXT,
  ai_employee_id_guess TEXT,
  ai_date_guess TEXT,
  ai_classification_guess TEXT,
  ai_confidence REAL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  UNIQUE(channel_id, message_id)
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_teams_pending_status ON teams_pending_reviews(status)');

// CV Database - candidates who scanned the office QR code and filled the
// public walk-in form (see routes/publicForms.js GET /apply, POST
// /api/cv-submissions) right before their interview. Deliberately a
// SEPARATE, simple table from `leads` per explicit instruction - no
// interview scheduling, outcome pipeline, or bot conversation attached,
// just a resume/contact inbox. Not office-scoped (the form itself has no
// city concept) - visible to root admin and any restricted_admin explicitly
// granted the 'cvdatabase' section, same pattern as Company Info/Webhook
// Settings/etc. Fields mirror the REAL "General Information Form" (AT/REC-II,
// Updated April 2025) HR already uses on paper - see routes/publicForms.js
// for the exact field-by-field source.
db.exec(`
CREATE TABLE IF NOT EXISTS cv_submissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT,
  cnic TEXT,
  date_of_birth TEXT,
  age INTEGER,
  gender TEXT,
  phone TEXT,
  email TEXT,
  employment_status TEXT,
  student_institute_degree TEXT,
  position_applied TEXT,
  position_applied_other TEXT,
  willing_contract INTEGER,
  available_timings INTEGER,
  chronic_disease INTEGER,
  chronic_disease_details TEXT,
  referral_name TEXT,
  referral_contact TEXT,
  signature_name TEXT,
  cv_link TEXT,
  source TEXT,
  created_at INTEGER NOT NULL,
  qualification TEXT,
  department TEXT,
  city TEXT,
  batch TEXT,
  candidate_source TEXT,
  remarks TEXT,
  scheduled_date TEXT,
  appeared_date TEXT,
  interviewer TEXT,
  status TEXT,
  acknowledgement TEXT,
  appeared_first_day TEXT,
  graduation_day TEXT,
  final_status TEXT,
  left_resign_terminate TEXT
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_cv_submissions_city_created ON cv_submissions(city, created_at);');
// Root admin's unscoped "every office's candidates" view needs its own
// sort-supporting index too - same reasoning as idx_leads_updated_at above.
db.exec('CREATE INDEX IF NOT EXISTS idx_cv_submissions_created_at ON cv_submissions(created_at);');

// Migration for cv_submissions DBs created before the HR-editable tracking
// columns existed (this table originally only captured what the candidate
// themselves filled in on the public form) - per explicit instruction, HR
// also needs to track the rest of their existing spreadsheet's columns
// (qualification/department/city/batch are free text; the rest are
// dropdowns validated against fixed option lists in services/cvSubmissions.js)
// against the same row, editable from the CV Database tab.
for (const col of [
  'qualification', 'department', 'city', 'batch', 'candidate_source', 'remarks',
  'scheduled_date', 'appeared_date', 'interviewer', 'status', 'acknowledgement',
  'appeared_first_day', 'graduation_day', 'final_status', 'left_resign_terminate',
]) {
  if (!columnExists('cv_submissions', col)) {
    db.exec(`ALTER TABLE cv_submissions ADD COLUMN ${col} TEXT;`);
  }
}

// Interview Evaluation Form - the real paper form (AT/REC, "INTERVIEW
// EVALUATION FORM", updated 10 May 2024) HR fills out DURING a candidate's
// interview, digitized here. One row per CV Database candidate
// (cv_submission_id, one-to-one - a candidate is only ever interviewed
// once), holding both interviewers' independent scoring of all 10 rated
// criteria (see services/interviewEvaluationFields.js - the column list is
// generated from there, not hand-duplicated here, so the two can never
// silently drift apart) plus the final Hire/Do Not Hire/Shortlist/Further
// Interview recommendation. Deliberately its own table rather than more
// cv_submissions columns - the general check-in info and the interview
// evaluation are filled in by different people at very different times.
db.exec(`
CREATE TABLE IF NOT EXISTS interview_evaluations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cv_submission_id INTEGER NOT NULL UNIQUE REFERENCES cv_submissions(id),
  ${evalFields.ALL_COLUMNS.map((c) => `${c} TEXT`).join(',\n  ')},
  updated_at INTEGER NOT NULL
)`);

// Learning from HR: when HR manually answers a question the bot couldn't,
// that reply is kept here as a suggested answer (Learning Center shows it
// pre-filled so HR can teach the bot with one click).
for (const col of ['suggested_answer', 'suggested_by']) {
  if (!columnExists('unanswered_questions', col)) db.exec(`ALTER TABLE unanswered_questions ADD COLUMN ${col} TEXT;`);
}

// Admin-editable bot message templates (Admin Settings -> Message Templates),
// scoped per office and per hiring position. `city`/`role` use '*' to mean
// "any" - the most specific match wins at send time (see
// services/messageTemplates.js resolveTemplate). One row per scope, so two
// HR users editing DIFFERENT scopes at the same time never overwrite each
// other; `updated_at` is used for optimistic-concurrency checks when two
// people edit the SAME scope.
db.exec(`
CREATE TABLE IF NOT EXISTS message_templates (
  template_key TEXT NOT NULL,
  city TEXT NOT NULL DEFAULT '*',
  role TEXT NOT NULL DEFAULT '*',
  body TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT,
  PRIMARY KEY (template_key, city, role)
)`);

function getConfig(key, fallback = null) {
  const row = db.prepare('SELECT value FROM config WHERE key = ?').get(key);
  if (!row) return fallback;
  try {
    return JSON.parse(row.value);
  } catch {
    return row.value;
  }
}

function setConfig(key, value) {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  db.prepare(
    `INSERT INTO config (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(key, serialized);
}

function seedFromEnv() {
  const offices = [
    { city: 'Faisalabad', idEnv: 'FAISALABAD_PHONE_NUMBER_ID', tokenEnv: 'FAISALABAD_ACCESS_TOKEN' },
    { city: 'Lahore', idEnv: 'LAHORE_PHONE_NUMBER_ID', tokenEnv: 'LAHORE_ACCESS_TOKEN' },
    { city: 'Islamabad', idEnv: 'ISLAMABAD_PHONE_NUMBER_ID', tokenEnv: 'ISLAMABAD_ACCESS_TOKEN' },
  ];

  const insertOffice = db.prepare(`
    INSERT INTO offices (city, phone_number_id, access_token, display_name, verified)
    VALUES (@city, @phone_number_id, @access_token, @display_name, 0)
    ON CONFLICT(city) DO NOTHING
  `);

  for (const o of offices) {
    const existing = db.prepare('SELECT city FROM offices WHERE city = ?').get(o.city);
    if (!existing) {
      insertOffice.run({
        city: o.city,
        phone_number_id: process.env[o.idEnv] || '',
        access_token: process.env[o.tokenEnv] || '',
        display_name: `${o.city} Office`,
      });
    }
  }

  if (getConfig('verify_token') === null) {
    setConfig('verify_token', process.env.WHATSAPP_VERIFY_TOKEN || 'change-this-verify-token');
  }
  if (getConfig('spreadsheet_id') === null) {
    setConfig('spreadsheet_id', process.env.GOOGLE_SPREADSHEET_ID || '');
  }
  if (getConfig('drive_folder_id') === null) {
    setConfig('drive_folder_id', process.env.GOOGLE_DRIVE_FOLDER_ID || '');
  }
  if (getConfig('messenger_page_id') === null) setConfig('messenger_page_id', '');
  if (getConfig('messenger_page_access_token') === null) setConfig('messenger_page_access_token', '');
  if (getConfig('instagram_business_account_id') === null) setConfig('instagram_business_account_id', '');
  if (getConfig('instagram_access_token') === null) setConfig('instagram_access_token', '');

  if (!db.prepare('SELECT key FROM company_info WHERE key = ?').get('knowledge')) {
    const { DEFAULT_COMPANY_KNOWLEDGE } = require('../knowledge/companyKnowledge');
    db.prepare('INSERT INTO company_info (key, value) VALUES (?, ?)').run(
      'knowledge',
      JSON.stringify(DEFAULT_COMPANY_KNOWLEDGE)
    );
  }

  // One-time migration: the old single, global interview-invite template
  // (config key 'interview_invite_template') becomes the "All offices / All
  // positions" row of the new scoped message_templates table.
  const legacyInvite = db.prepare("SELECT value FROM config WHERE key = 'interview_invite_template'").get();
  if (legacyInvite && legacyInvite.value && legacyInvite.value.trim()) {
    db.prepare(
      `INSERT INTO message_templates (template_key, city, role, body, updated_at, updated_by)
       VALUES ('interview_invite', '*', '*', ?, ?, 'migration')
       ON CONFLICT(template_key, city, role) DO NOTHING`
    ).run(legacyInvite.value, Date.now());
    db.prepare("DELETE FROM config WHERE key = 'interview_invite_template'").run();
  }
}

seedFromEnv();
backfillTardySyncKeys();

module.exports = { db, getConfig, setConfig };
