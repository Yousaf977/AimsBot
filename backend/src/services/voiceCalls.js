// voiceCalls.js - The aimsbot-side "brain" for the Interview Confirmation
// Voice Agent. This service decides WHO is due for an outbound confirmation
// call and WHEN (calling window, retry timing, attempt cap), and records
// what each call resulted in - it does NOT place calls or talk to Twilio/
// Groq/ElevenLabs itself. The actual call mechanics live in the separate
// aimstech-voice-receptionist Python project, which calls this service's
// HTTP endpoints (see routes/voiceCalls.js) to fetch who to call and report
// back what happened.
//
// DELIBERATELY SELF-CONTAINED, per explicit instruction: this whole module
// is NOT mixed into the existing recruitment bot's files. It owns its own
// table (voice_call_state, created below - not a new column on the
// existing `leads` table) and its own config key, both managed right here
// rather than in db/index.js's shared migration block. leads.js/
// flowEngine.js/db/index.js are never edited by this feature and never
// need to know this table exists - the only place this module reaches
// into the existing bot at all is a read-only JOIN against `leads` for
// candidate info, and calling leads.js's ALREADY-PUBLIC
// setInterviewOutcome() function (never touching leads.js's own code).
// Changing/removing this whole module later is just deleting these two
// files (this one and routes/voiceCalls.js) plus its one line in
// server.js - nothing else in the app depends on it existing.

const { db, getConfig, setConfig } = require('../db');
const crypto = require('crypto');
const leadsService = require('./leads');
const { nextInterviewDate, nextInterviewDayAfter, formatInterviewDate, resolveRequestedWeekday, parseRequestedTime } = require('../utils/dates');
const { getKnowledge } = require('./companyInfo');
const { roleTerms } = require('../knowledge/companyKnowledge');

db.exec(`
CREATE TABLE IF NOT EXISTS voice_call_state (
  lead_id INTEGER PRIMARY KEY,
  call_attempts INTEGER NOT NULL DEFAULT 0,
  call_next_attempt_at INTEGER,
  call_outcome TEXT,
  call_notes TEXT,
  call_flagged_for_human INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
)`);

// Single company-wide shared secret the voice-agent Python service
// authenticates its GET /api/voice-calls/due and POST /.../outcome
// requests with (see routes/voiceCalls.js) - not per-office like
// tardy_sync_api_key, since voice calling isn't scoped that way. Stored in
// the existing generic config key-value table (no schema change needed -
// that table already exists for exactly this kind of per-feature setting),
// generated on first access.
function getOrCreateVoiceAgentApiKey() {
  let key = getConfig('voice_agent_api_key');
  if (!key) {
    key = crypto.randomBytes(24).toString('hex');
    setConfig('voice_agent_api_key', key);
  }
  return key;
}

function regenerateVoiceAgentApiKey() {
  const key = crypto.randomBytes(24).toString('hex');
  setConfig('voice_agent_api_key', key);
  return key;
}

// Per explicit instruction: at most 3 attempts before a lead is taken out of
// the auto-calling pool and flagged for a real person to follow up instead.
const MAX_CALL_ATTEMPTS = 3;

// Per explicit instruction: only place calls 12:00 PM - 10:00 PM. Checked in
// Asia/Karachi regardless of what timezone the server itself runs in (a VPS
// defaults to UTC more often than not) - every office this app serves is in
// Pakistan, so one shared timezone is correct here (not per-candidate).
const WINDOW_START_HOUR = 12;
const WINDOW_END_HOUR = 22;
const TIMEZONE = 'Asia/Karachi';

// Outcomes that mean "this candidate needs no more confirmation calls" -
// either they gave a clear answer (confirmed/declined), or asked to
// reschedule, which recordCallOutcome now handles fully automatically
// (books the next available slot and re-syncs the Sheet - see that
// function for why it doesn't need a human anymore either).
const TERMINAL_OUTCOMES = new Set(['CONFIRMED', 'NOT_INTERESTED', 'RESCHEDULE_REQUESTED']);

// Duplicated from flowEngine.js's own resolveNextAvailableInterviewDate/
// MAX_INTERVIEWS_PER_OFFICE_PER_DAY on purpose, NOT imported from there -
// this module stays self-contained per the original instruction (see module
// docstring at the top of this file), and flowEngine.js's already-working
// apply-flow code is never touched by this feature. If the 80/day cap
// policy ever changes, update BOTH this constant and flowEngine.js's copy.
const MAX_INTERVIEWS_PER_OFFICE_PER_DAY = 80;

function resolveNextAvailableInterviewDate(city) {
  let date = nextInterviewDate(new Date());
  for (let i = 0; i < 60; i++) {
    if (leadsService.countInterviewsOnDate(city, date.getTime()) < MAX_INTERVIEWS_PER_OFFICE_PER_DAY) {
      return date;
    }
    date = nextInterviewDayAfter(date);
  }
  return date;
}

// Per explicit instruction (2026-08-21, superseding the auto-assign-only
// behavior above): when the candidate and voice agent have agreed on and
// CONFIRMED a specific new day/time (see prompts.py's [RESCHEDULE_TO:...]
// tag, only ever attached after a live read-back/confirmation on the call -
// never raw unconfirmed speech), book THAT slot instead of just the next
// available one - while still respecting the same 80/office/day cap a fresh
// application uses, rolling forward day-by-day (same time-of-day) if their
// requested day is already full. Falls back to resolveNextAvailableInterviewDate
// (the original safe default) if requestedDateTime is missing, or doesn't
// contain a recognizable weekday, or resolves to a day the office is closed
// (Sunday/first-Saturday-holiday) - this should be rare given the tag is
// only attached after confirmation, but a fresh applicant's default is a far
// better fallback than silently booking a closed day.
function resolveRequestedInterviewDate(city, requestedDateTime, fallbackHour, fallbackMinute) {
  const now = new Date();
  const weekdayResult = requestedDateTime ? resolveRequestedWeekday(requestedDateTime, now) : null;
  if (!weekdayResult || weekdayResult.isSunday || weekdayResult.isFirstSaturdayHoliday) {
    return resolveNextAvailableInterviewDate(city);
  }

  const timeResult = parseRequestedTime(requestedDateTime);
  let date = weekdayResult.date;
  date.setHours(timeResult ? timeResult.hour : fallbackHour, timeResult ? timeResult.minute : fallbackMinute, 0, 0);

  for (let i = 0; i < 60; i++) {
    if (leadsService.countInterviewsOnDate(city, date.getTime()) < MAX_INTERVIEWS_PER_OFFICE_PER_DAY) {
      return date;
    }
    date = nextInterviewDayAfter(date);
  }
  return date;
}

// Maps a call outcome onto the EXISTING recruitment-pipeline dropdown
// (services/leads.js OUTCOME_LABELS) - keeps the Leads tab's Outcome column
// meaningful even for someone who never opens the raw call_outcome/call_notes
// detail. NOT_RESPONDING/NOT_INTERESTED now have exact matching pipeline
// stages, used directly; the rest (CONFIRMED/RESCHEDULE_CALLBACK/
// FOLLOWUP_NEEDED) still have no clean 1:1 match, so - same as the old
// design's single coarse "called" catch-all before the pipeline grew a
// 1st/2nd/3rd/4th-time-called split - they fall back to called_1st, since
// the real nuance lives in call_outcome/call_notes either way.
const PIPELINE_STAGE_FOR_OUTCOME = {
  CONFIRMED: 'called_1st',
  RESCHEDULE_REQUESTED: 'rescheduled',
  RESCHEDULE_CALLBACK: 'called_1st',
  NOT_INTERESTED: 'not_interested',
  FOLLOWUP_NEEDED: 'called_1st',
  NOT_RESPONDING: 'not_responding',
};

function karachiHourNow(date = new Date()) {
  // Intl gives us the hour in Asia/Karachi without caring what timezone the
  // Node process itself is running in - more robust than manually adding a
  // fixed UTC+5 offset (which would silently break if Pakistan ever changes
  // its offset rule, however unlikely).
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: TIMEZONE, hour: 'numeric', hour12: false }).formatToParts(date);
  const hourPart = parts.find((p) => p.type === 'hour').value;
  return Number(hourPart) % 24; // Intl can format midnight as "24" depending on locale/ICU version
}

function isWithinCallingWindow(date = new Date()) {
  const hour = karachiHourNow(date);
  return hour >= WINDOW_START_HOUR && hour < WINDOW_END_HOUR;
}

// Rolls `date` forward to the next moment the calling window is open -
// today at WINDOW_START_HOUR if `date` is before the window, or tomorrow at
// WINDOW_START_HOUR if `date` is at/after WINDOW_END_HOUR. Works in Karachi
// wall-clock time (via the Intl parts above), then converts back to a real
// Date/ms - avoids hand-rolling timezone arithmetic on raw UTC epoch math.
function nextWindowOpen(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: 'numeric', hour12: false,
  }).formatToParts(date);
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  const year = get('year');
  const month = get('month');
  const day = get('day');
  const hour = get('hour') % 24;

  // Build a Date representing "today at WINDOW_START_HOUR in Karachi" by
  // computing the UTC instant for that wall-clock time (Karachi is a fixed
  // UTC+5, no DST) - simplest correct approach given Pakistan has no DST.
  const KARACHI_UTC_OFFSET_HOURS = 5;
  function karachiWallClockToUtcMs(y, mo, d, h) {
    return Date.UTC(y, mo - 1, d, h - KARACHI_UTC_OFFSET_HOURS, 0, 0, 0);
  }

  if (hour < WINDOW_START_HOUR) {
    return karachiWallClockToUtcMs(year, month, day, WINDOW_START_HOUR);
  }
  // At/after WINDOW_END_HOUR (or already mid-window, but this function is
  // only ever called when we know we're pushing past the window) - next day.
  const tomorrow = new Date(karachiWallClockToUtcMs(year, month, day, WINDOW_START_HOUR) + 24 * 60 * 60 * 1000);
  return tomorrow.getTime();
}

// Computes when the NEXT retry attempt should happen, given "now" - +1 hour,
// rolled forward to the next window-open moment if that lands outside
// 12PM-10PM (per explicit instruction).
function computeNextRetryAt(now = Date.now()) {
  const oneHourLater = now + 60 * 60 * 1000;
  if (isWithinCallingWindow(new Date(oneHourLater))) return oneHourLater;
  return nextWindowOpen(new Date(oneHourLater));
}

// Every candidate eligible for an outbound confirmation call RIGHT NOW -
// returns [] outright if we're currently outside the calling window (no
// calls should be placed at all, not even ones "due"), matching the
// "queue any pending calls outside this window for the next available
// slot" instruction - the next poll, once inside the window, picks them
// back up naturally since call_next_attempt_at is already in the past.
// Read-only against `leads` (a LEFT JOIN, never a write) - all mutable
// call-tracking state lives in this module's own voice_call_state table.
function getDueCandidates({ limit = 25, now: nowDate = new Date() } = {}) {
  if (!isWithinCallingWindow(nowDate)) return [];

  const now = nowDate.getTime();
  const todayStart = new Date(nowDate);
  todayStart.setHours(0, 0, 0, 0);

  const rows = db
    .prepare(
      `SELECT l.* FROM leads l
       LEFT JOIN voice_call_state s ON s.lead_id = l.id
       WHERE l.interview_date IS NOT NULL
         AND l.interview_date >= ?
         AND COALESCE(s.call_flagged_for_human, 0) = 0
         AND COALESCE(s.call_attempts, 0) < ?
         AND (s.call_outcome IS NULL OR s.call_outcome NOT IN ('CONFIRMED', 'NOT_INTERESTED', 'RESCHEDULE_REQUESTED'))
         AND (s.call_next_attempt_at IS NULL OR s.call_next_attempt_at <= ?)
       ORDER BY COALESCE(s.call_next_attempt_at, 0) ASC, l.interview_date ASC
       LIMIT ?`
    )
    .all(todayStart.getTime(), MAX_CALL_ATTEMPTS, now, limit);

  return rows.map(rowToCandidate);
}

function rowToCandidate(row) {
  const interviewDate = new Date(row.interview_date);
  return {
    candidate_id: String(row.id),
    name: row.name || 'there',
    phone: row.phone,
    role: row.job_applied_for || 'the role you applied for',
    interview_date: interviewDate.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' }),
    interview_time: interviewDate.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }),
    interview_location: row.source_office ? `our ${row.source_office} office` : `our ${row.living_city} office`,
  };
}

// One candidate, for the voice agent to greet by name and know their city,
// role and current interview (if any) before it speaks. Read-only.
function getCandidate(candidateId) {
  const row = db.prepare('SELECT * FROM leads WHERE id = ?').get(candidateId);
  if (!row) return null;
  const hasInterview = row.interview_date != null;
  return {
    ...rowToCandidate(row),
    city: row.living_city || row.source_office || null,
    interview_date: hasInterview ? rowToCandidate(row).interview_date : null,
    interview_time: hasInterview ? rowToCandidate(row).interview_time : null,
  };
}

function localYmd(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// The next interview days an office still has room on (same open-day rules
// and 80/day cap that booking uses), plus the office's walk-in window, so
// the voice agent offers only days that recordCallOutcome would accept as-is.
function getOpenInterviewDays(city, { role, days = 6, now = new Date() } = {}) {
  const knowledge = getKnowledge();
  if (!knowledge.offices?.[city]) throw new Error(`Unknown office: ${city}`);
  const interviewWindow = roleTerms(knowledge, city, role ? { title: role } : null).interviewWindow || '';
  const wanted = Math.min(Math.max(Number(days) || 6, 1), 14);
  const open = [];
  let date = nextInterviewDate(now);
  for (let i = 0; open.length < wanted && i < 60; i++) {
    const booked = leadsService.countInterviewsOnDate(city, date.getTime());
    if (booked < MAX_INTERVIEWS_PER_OFFICE_PER_DAY) {
      open.push({ date: localYmd(date), label: formatInterviewDate(date), remaining: MAX_INTERVIEWS_PER_OFFICE_PER_DAY - booked });
    }
    date = nextInterviewDayAfter(date);
  }
  return { city, interviewWindow, days: open };
}

const VALID_CALL_OUTCOMES = ['CONFIRMED', 'RESCHEDULE_REQUESTED', 'RESCHEDULE_CALLBACK', 'NOT_INTERESTED', 'FOLLOWUP_NEEDED', 'NOT_RESPONDING'];

// Records what one call attempt resulted in, and schedules (or clears) the
// next attempt accordingly:
//   - CONFIRMED / NOT_INTERESTED: done, no more calls needed.
//   - RESCHEDULE_REQUESTED: also done calling automatically. Per explicit
//     instruction (2026-08-21): if the voice agent confirmed a specific new
//     day/time with the candidate on the call (requestedDateTime, e.g.
//     "Tuesday 6:00 PM" - see prompts.py's [RESCHEDULE_TO:...] tag, only
//     ever attached after a live read-back confirmation), book THAT slot
//     (see resolveRequestedInterviewDate above) - still respecting the same
//     80/office/day cap a fresh application uses, rolling to the next
//     available day at the SAME time if their requested day is already
//     full. Falls back to resolveNextAvailableInterviewDate (the original
//     auto-assign-only behavior) if requestedDateTime is missing or
//     unparseable. Either way, the new date is written to
//     `leads.interview_date` AND re-synced to the Google Sheet via
//     leadsService.updateInterviewDate (leads.js's own already-public
//     function - never a raw UPDATE against `leads` from this file), and
//     returned to the caller so the voice agent can read the real
//     confirmed date/time back to the candidate before the call ends.
//   - NOT_RESPONDING / RESCHEDULE_CALLBACK / FOLLOWUP_NEEDED: retry in ~1
//     hour (rolled to the next window-open moment if needed), UNLESS this
//     was already the MAX_CALL_ATTEMPTS-th attempt, in which case it's
//     flagged for human follow-up instead of retried again.
async function recordCallOutcome(candidateId, { outcome, notes, requestedDateTime, now: nowMs = Date.now() } = {}) {
  if (!VALID_CALL_OUTCOMES.includes(outcome)) {
    throw new Error(`outcome must be one of: ${VALID_CALL_OUTCOMES.join(', ')}.`);
  }
  const lead = db.prepare('SELECT * FROM leads WHERE id = ?').get(candidateId);
  if (!lead) throw new Error('Lead not found.');

  const existingState = db.prepare('SELECT call_attempts FROM voice_call_state WHERE lead_id = ?').get(candidateId);
  const attempts = (existingState?.call_attempts || 0) + 1;
  const now = nowMs;
  let nextAttemptAt = null;
  let flaggedForHuman = 0;
  let rescheduledTo = null;

  if (outcome === 'RESCHEDULE_REQUESTED') {
    const existingInterview = new Date(lead.interview_date || Date.now());
    const newDate = resolveRequestedInterviewDate(
      lead.living_city,
      requestedDateTime,
      existingInterview.getHours(),
      existingInterview.getMinutes()
    );
    await leadsService.updateInterviewDate(lead.phone, lead.living_city, newDate.getTime());
    rescheduledTo = {
      interview_date: newDate.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' }),
      interview_time: newDate.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }),
    };
    nextAttemptAt = null;
    flaggedForHuman = 0; // fully automated now - no human follow-up needed
  } else if (TERMINAL_OUTCOMES.has(outcome)) {
    nextAttemptAt = null;
    flaggedForHuman = 0;
  } else if (attempts >= MAX_CALL_ATTEMPTS) {
    nextAttemptAt = null;
    flaggedForHuman = 1;
  } else {
    nextAttemptAt = computeNextRetryAt(now);
  }

  db.prepare(
    `INSERT INTO voice_call_state (lead_id, call_attempts, call_next_attempt_at, call_outcome, call_notes, call_flagged_for_human, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(lead_id) DO UPDATE SET
       call_attempts = excluded.call_attempts,
       call_next_attempt_at = excluded.call_next_attempt_at,
       call_outcome = excluded.call_outcome,
       call_notes = excluded.call_notes,
       call_flagged_for_human = excluded.call_flagged_for_human,
       updated_at = excluded.updated_at`
  ).run(candidateId, attempts, nextAttemptAt, outcome, notes || null, flaggedForHuman, now);

  // Bridge into the existing recruitment-pipeline dropdown (see
  // services/leads.js OUTCOME_LABELS) so the Leads tab reflects this call
  // even for someone who never looks at the raw call-outcome detail. This
  // is the ONLY point this module ever touches `leads` data, and it does so
  // through leads.js's own already-public function - never a raw UPDATE
  // against `leads` from this file.
  const pipelineStage = PIPELINE_STAGE_FOR_OUTCOME[outcome];
  if (pipelineStage) {
    // Fire-and-forget from this function's perspective - mergeInterviewOutcome
    // already best-effort re-syncs to the Sheet and never throws on a Sheets
    // hiccup. MERGED into the multi-select outcome list (not a replace), so
    // a call result never wipes outcomes HR set by hand.
    leadsService.mergeInterviewOutcome(candidateId, { add: [pipelineStage] }).catch((err) => {
      console.error(`[voiceCalls] Failed to bridge call outcome into interview_outcome for lead ${candidateId}:`, err.message);
    });
  }

  return { attempts, nextAttemptAt, flaggedForHuman: !!flaggedForHuman, rescheduledTo };
}

module.exports = {
  MAX_CALL_ATTEMPTS,
  WINDOW_START_HOUR,
  WINDOW_END_HOUR,
  isWithinCallingWindow,
  computeNextRetryAt,
  getDueCandidates,
  recordCallOutcome,
  getCandidate,
  getOpenInterviewDays,
  VALID_CALL_OUTCOMES,
  getOrCreateVoiceAgentApiKey,
  regenerateVoiceAgentApiKey,
};
