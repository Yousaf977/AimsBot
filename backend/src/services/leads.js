const { db } = require('../db');
const googleSheets = require('./googleSheets');
const { formatSheetDateTime } = require('../utils/dates');

// The full recruitment pipeline stage list - single source of truth shared
// by the PATCH /leads/:id/interview-outcome route's validation
// (routes/admin.js), the Leads tab's dropdown (frontend/LeadsViewer.jsx,
// kept in the same order), and the Sheet Notes-column label below, so all
// three can never drift apart. Order matters here - it's the display order
// in the dropdown, roughly following a candidate's real journey from first
// contact through to final result.
const OUTCOME_LABELS = {
  called_1st: '1st time Called',
  called_2nd: '2nd time Called',
  called_3rd: '3rd time Called',
  called_4th: '4th time Called',
  busy: 'Busy',
  not_responding: 'Not Responding',
  not_interested: 'Not Interested',
  located_afar: 'Located Afar',
  under_18: 'Under 18',
  hang_up: 'Hang Up',
  scheduled: 'Scheduled',
  rescheduled: 'Rescheduled',
  showed_up: 'Showed up',
  conducted: 'Conducted',
  shortlisted: 'Shortlisted',
  rejected: 'Rejected',
  training_acknowledged: 'Training Acknowledged',
  showed_up_first_day: 'Showed up on First Day',
  showed_up_graduation_day: 'Showed Up on Graduation Day',
  graduated: 'Graduated',
  failed: 'Failed',
};
const VALID_OUTCOMES = Object.keys(OUTCOME_LABELS);

// Matches any current outcome label, bracketed - built from OUTCOME_LABELS
// itself so adding a new outcome above never requires remembering to update
// this regex too. Also matches an older comma-joined multi-label tag
// ("[1st time Called, Busy]") so those get replaced too.
const OUTCOME_LABEL_ALT = `(?:${Object.values(OUTCOME_LABELS).join('|')})`;
const OUTCOME_TAG_RE = new RegExp(`\\s*\\[${OUTCOME_LABEL_ALT}(?:, ${OUTCOME_LABEL_ALT})*\\]\\s*`, 'g');

// Bracketed so it's reliably identifiable and replaceable inside the Notes
// column on re-toggle (e.g. HR picks Not Responding, then later reaches them
// and picks Graduated) without wiping out or duplicating any other free-text
// note already in that cell (e.g. "Candidate could not provide an email.").
// `outcomeLabel` may be one label or an array of labels (one tag each).
function composeNotesWithOutcome(existingNotes, outcomeLabel) {
  const stripped = (existingNotes || '').replace(OUTCOME_TAG_RE, ' ').trim();
  const labels = (Array.isArray(outcomeLabel) ? outcomeLabel : [outcomeLabel]).filter(Boolean);
  if (!labels.length) return stripped;
  const tags = labels.map((l) => `[${l}]`).join(' ');
  return stripped ? `${stripped} ${tags}` : tags;
}

// interview_outcome is stored as a JSON array of codes (multi-select); older
// rows may hold a bare code. Always returns an array of valid codes.
function parseOutcomes(stored) {
  if (!stored) return [];
  let codes;
  try {
    const parsed = JSON.parse(stored);
    codes = Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    codes = [stored];
  }
  return codes.filter((o) => VALID_OUTCOMES.includes(o));
}

function outcomeLabelsFor(stored) {
  return parseOutcomes(stored).map((o) => OUTCOME_LABELS[o] || o);
}

// Local cache of every lead, mirrored alongside the Google Sheet write on
// every upsert. The Admin Panel's Leads Viewer reads from here so it stays
// fast and available even if a Sheets API call is slow/down at that moment.
function upsertLocalLead(lead) {
  const now = Date.now();
  const existing = db
    .prepare('SELECT id FROM leads WHERE phone = ? AND living_city = ?')
    .get(lead.phone, lead.livingCity);

  if (existing) {
    // interview_done is deliberately NOT touched here - re-syncing a lead
    // (e.g. the candidate reapplies) refreshes interview_date but must never
    // silently un-mark an interview HR already toggled done. Only
    // setInterviewDone below changes that column.
    db.prepare(
      `UPDATE leads SET name = ?, channel = ?, email = ?, cv_link = ?, cv_upload_attempts = ?,
       job_applied_for = ?, source_office = ?, notes = ?, sheet_row_number = ?, interview_date = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      lead.name,
      lead.channel || 'whatsapp',
      lead.email,
      lead.cvLink || null,
      lead.cvUploadAttempts || 0,
      lead.jobAppliedFor,
      lead.sourceOffice,
      lead.notes || null,
      lead.sheetRowNumber || null,
      lead.interviewDate ?? null,
      now,
      existing.id
    );
    return existing.id;
  }

  const info = db
    .prepare(
      `INSERT INTO leads (phone, channel, name, email, living_city, cv_link, cv_upload_attempts,
       job_applied_for, source_office, notes, sheet_row_number, interview_date, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      lead.phone,
      lead.channel || 'whatsapp',
      lead.name,
      lead.email,
      lead.livingCity,
      lead.cvLink || null,
      lead.cvUploadAttempts || 0,
      lead.jobAppliedFor,
      lead.sourceOffice,
      lead.notes || null,
      lead.sheetRowNumber || null,
      lead.interviewDate ?? null,
      now,
      now
    );
  return info.lastInsertRowid;
}

function findCompletedLead(phone) {
  return db
    .prepare('SELECT * FROM leads WHERE phone = ? ORDER BY updated_at DESC LIMIT 1')
    .get(phone);
}

// Same (phone, living_city) pair as the leads table's own UNIQUE constraint
// - used by flowEngine.js's re-application cooldown check to find whether
// THIS candidate already has an interview on file for THIS SAME city (a
// fresh application to a DIFFERENT city is unaffected - that's a genuinely
// different office's interview slot).
function findLeadByPhoneAndCity(phone, livingCity) {
  return db.prepare('SELECT * FROM leads WHERE phone = ? AND living_city = ?').get(phone, livingCity);
}

// Builds a `city` clause/params pair shared by listLeads/listInterviews -
// `city` may be a single city string (HR/root-admin filter), an array of
// cities (a restricted_admin account's permitted office list, merged - see
// routes/admin.js resolveOfficeScopeFor), or omitted/null (root admin, no
// filter at all).
function buildCityClause(city) {
  if (Array.isArray(city)) {
    if (!city.length) return { empty: true };
    return { clause: `living_city IN (${city.map(() => '?').join(',')})`, params: city };
  }
  if (city) return { clause: 'living_city = ?', params: [city] };
  return { clause: null, params: [] };
}

// `createdAfter` (ms epoch, or null/undefined for no restriction) implements
// the Assign Roles "share existing history" toggle (see services/hrUsers.js/
// adminUsers.js history_cutoff) - an account created with that box unchecked
// only ever sees leads/interviews created at or after its own creation time.
function listLeads({ city, createdAfter } = {}) {
  const { clause: cityClause, params: cityParams, empty } = buildCityClause(city);
  if (empty) return [];
  const clauses = [cityClause, createdAfter ? 'created_at >= ?' : null].filter(Boolean);
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const params = createdAfter ? [...cityParams, createdAfter] : cityParams;
  return db.prepare(`SELECT * FROM leads ${where} ORDER BY updated_at DESC`).all(...params);
}

// Scheduled Interviews tab (see routes/admin.js /interviews) - only leads
// that actually have an interview date on file, soonest first.
function listInterviews({ city, createdAfter } = {}) {
  const { clause: cityClause, params: cityParams, empty } = buildCityClause(city);
  if (empty) return [];
  const clauses = ['interview_date IS NOT NULL', cityClause, createdAfter ? 'created_at >= ?' : null].filter(Boolean);
  const params = createdAfter ? [...cityParams, createdAfter] : cityParams;
  return db.prepare(`SELECT * FROM leads WHERE ${clauses.join(' AND ')} ORDER BY interview_date ASC`).all(...params);
}

// Canonical form of a phone number for duplicate detection only - digits
// only, and a local 03xx number becomes 923xx, so "+92 300 1234567",
// "0300-1234567" and "923001234567" all compare equal. Never written back
// to the database; stored phone values are left exactly as they came in.
function normalizePhone(phone) {
  let digits = String(phone || '').replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('0')) digits = `92${digits.slice(1)}`;
  return digits;
}

// The Interview Outcomes tab (and its unscheduled/scheduled exports) must show
// ONE row per real candidate. The same person can legitimately have one lead
// row per city they applied to (leads are keyed by phone + living_city), and
// the same number can be stored in different formats - so rows are grouped by
// normalizePhone(). Each group has one primary row: the one with an interview
// date if any (the most recent such), otherwise the most recently updated.
// The group counts as "scheduled" if ANY of its rows has an interview date,
// so a candidate with a booked interview in one city never shows up in the
// "Unscheduled" list because of a second, unbooked application elsewhere.
// `otherCities` lists the cities of the group's other rows so nothing is
// hidden - the primary row still carries the outcome/remark.
function listUniqueCandidates({ city, createdAfter, mode = 'all' } = {}) {
  const rows = listLeads({ city, createdAfter });
  const groups = new Map();
  for (const row of rows) {
    const key = normalizePhone(row.phone) || `id:${row.id}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }

  const result = [];
  for (const members of groups.values()) {
    const scheduledMembers = members.filter((r) => r.interview_date);
    const isScheduled = scheduledMembers.length > 0;
    if (mode === 'scheduled' && !isScheduled) continue;
    if (mode === 'unscheduled' && isScheduled) continue;

    const pool = isScheduled ? scheduledMembers : members;
    const primary = pool.slice().sort((a, b) => (b.interview_date || 0) - (a.interview_date || 0) || b.updated_at - a.updated_at)[0];
    const otherCities = members.filter((r) => r.id !== primary.id).map((r) => r.living_city);
    result.push({ ...primary, otherCities: [...new Set(otherCities)] });
  }

  return result.sort((a, b) => b.updated_at - a.updated_at);
}

// The flip side of listInterviews above - every lead with NO interview date
// on file at all, oldest-updated first (so the ones that have been sitting
// unscheduled longest surface at the top of a calling list). Powers the
// Interview Outcomes tab's "Unscheduled only" filter/export, for a calling
// campaign through candidates nobody's gotten to yet.
function listUnscheduledLeads({ city, createdAfter } = {}) {
  const { clause: cityClause, params: cityParams, empty } = buildCityClause(city);
  if (empty) return [];
  const clauses = ['interview_date IS NULL', cityClause, createdAfter ? 'created_at >= ?' : null].filter(Boolean);
  const params = createdAfter ? [...cityParams, createdAfter] : cityParams;
  return db.prepare(`SELECT * FROM leads WHERE ${clauses.join(' AND ')} ORDER BY updated_at ASC`).all(...params);
}

// Candidate-driven reschedule (see conversation/flowEngine.js
// handleRescheduleRequest) - updates the SAME lead row's interview date
// in place. Deliberately does not touch interview_done - if HR somehow
// already marked the old date done, a reschedule shouldn't silently affect
// that; interview_done only ever changes via the explicit toggle route.
// Also best-effort re-syncs the Sheet's "Interview Date" column so a
// reschedule doesn't leave it showing the old date - same
// log-but-never-throw pattern as setInterviewOutcome, since the local
// update (already committed above) must not be blocked by a transient
// Sheets/network issue.
async function updateInterviewDate(phone, livingCity, interviewDateMs) {
  db.prepare('UPDATE leads SET interview_date = ?, updated_at = ? WHERE phone = ? AND living_city = ?').run(
    interviewDateMs,
    Date.now(),
    phone,
    livingCity
  );

  const lead = db.prepare('SELECT * FROM leads WHERE phone = ? AND living_city = ?').get(phone, livingCity);
  if (!lead) return;
  try {
    await googleSheets.upsertLeadRow(livingCity, {
      dateTime: formatSheetDateTime(new Date(lead.created_at)),
      name: lead.name,
      phone: lead.phone,
      email: lead.email,
      cvLink: lead.cv_link,
      livingCity: lead.living_city,
      jobAppliedFor: lead.job_applied_for,
      sourceOffice: lead.source_office,
      channel: lead.channel,
      notes: composeNotesWithOutcome(lead.notes, outcomeLabelsFor(lead.interview_outcome)),
      interviewDate: interviewDateMs,
    });
  } catch (err) {
    console.error(`[leads] Failed to sync rescheduled interview date to Sheets for ${phone}/${livingCity}:`, err.message);
  }
}

// Powers the Leads tab's calendar Excel download - every lead with an
// interview scheduled on the SAME CALENDAR DAY as `dateMs` (local server
// time, matching countInterviewsOnDate's day-boundary logic below), scoped
// by city the same way listInterviews already is.
function listInterviewsOnDate({ city, dateMs, createdAfter }) {
  const { clause: cityClause, params: cityParams, empty } = buildCityClause(city);
  if (empty) return [];
  const dayStart = new Date(dateMs);
  dayStart.setHours(0, 0, 0, 0);
  const dayEnd = dayStart.getTime() + 24 * 60 * 60 * 1000;
  const clauses = ['interview_date >= ?', 'interview_date < ?', cityClause, createdAfter ? 'created_at >= ?' : null].filter(Boolean);
  const params = [dayStart.getTime(), dayEnd, ...cityParams, ...(createdAfter ? [createdAfter] : [])];
  return db.prepare(`SELECT * FROM leads WHERE ${clauses.join(' AND ')} ORDER BY interview_date ASC`).all(...params);
}

// Counts leads already scheduled for the SAME CALENDAR DAY as `dateMs`, for
// one specific office (living_city) - used to cap interview scheduling at
// MAX_INTERVIEWS_PER_OFFICE_PER_DAY (see conversation/flowEngine.js
// resolveNextAvailableInterviewDate) per explicit instruction, so a single
// day's walk-ins never silently pile up past a manageable number; anyone
// past the cap rolls over to the next available day automatically. Compares
// by calendar day (not exact ms) since two candidates confirming at
// different times of the same day get slightly different interview_date
// timestamps despite both landing "today".
function countInterviewsOnDate(city, dateMs) {
  const dayStart = new Date(dateMs);
  dayStart.setHours(0, 0, 0, 0);
  const dayEnd = dayStart.getTime() + 24 * 60 * 60 * 1000;
  const row = db
    .prepare('SELECT COUNT(*) AS n FROM leads WHERE living_city = ? AND interview_date >= ? AND interview_date < ?')
    .get(city, dayStart.getTime(), dayEnd);
  return row.n;
}

function setInterviewDone(id, done) {
  db.prepare('UPDATE leads SET interview_done = ?, updated_at = ? WHERE id = ?').run(done ? 1 : 0, Date.now(), id);
}

// Scheduled Interviews tab's Graduated/Rejected dropdown (replaces the old
// done/not-done checkbox above). `outcome` is null (clear the decision),
// 'graduated', or 'rejected'. Updates the local DB row immediately, then
// best-effort re-syncs the WHOLE row to the Google Sheet (upsertLeadRow
// overwrites the entire row, not a single cell) with the outcome folded
// into the Notes column per explicit instruction. A Sheets hiccup is logged
// but never thrown - the dashboard's own record of the decision must not be
// blocked by a transient Sheets/network issue.
// HR's free-text remark for one candidate (see db/index.js's comment on the
// `hr_remark` column) - used by the "Interview Outcomes" tab's Remark
// dropdown/custom text box. `remark` null/'' clears it back to blank.
// Deliberately NOT synced to the Google Sheet or touched by anything else
// that writes to this lead - the only way this column ever changes is
// through this one function.
function setHrRemark(id, remark) {
  const lead = db.prepare('SELECT id FROM leads WHERE id = ?').get(id);
  if (!lead) throw new Error('Lead not found.');
  db.prepare('UPDATE leads SET hr_remark = ?, updated_at = ? WHERE id = ?').run(remark || null, Date.now(), id);
}

async function setInterviewOutcome(id, outcomes) {
  // Handle both legacy single outcome and new array of outcomes
  let valid = [];
  if (outcomes) {
    if (Array.isArray(outcomes)) {
      valid = [...new Set(outcomes.filter((o) => VALID_OUTCOMES.includes(o)))];
    } else if (typeof outcomes === 'string' && VALID_OUTCOMES.includes(outcomes)) {
      // Legacy single outcome - store as JSON array with one element
      valid = [outcomes];
    }
  }

  const lead = db.prepare('SELECT id FROM leads WHERE id = ?').get(id);
  if (!lead) throw new Error('Lead not found.');

  db.prepare('UPDATE leads SET interview_outcome = ?, updated_at = ? WHERE id = ?').run(valid.length ? JSON.stringify(valid) : null, Date.now(), id);
  await syncOutcomeToSheet(id);
  return valid;
}

// Multi-user-safe edit: merges `add`/`remove` codes into whatever is stored
// RIGHT NOW (synchronous read-modify-write, no await in between), so two HR
// users adding different outcomes at once both keep theirs - unlike
// setInterviewOutcome's whole-array overwrite. Removals apply first, so a
// code in both lists ends up present. Returns the resulting array.
async function mergeInterviewOutcome(id, { add = [], remove = [] } = {}) {
  const lead = db.prepare('SELECT interview_outcome FROM leads WHERE id = ?').get(id);
  if (!lead) throw new Error('Lead not found.');
  const next = parseOutcomes(lead.interview_outcome).filter((o) => !remove.includes(o));
  for (const o of add) {
    if (VALID_OUTCOMES.includes(o) && !next.includes(o)) next.push(o);
  }
  db.prepare('UPDATE leads SET interview_outcome = ?, updated_at = ? WHERE id = ?').run(next.length ? JSON.stringify(next) : null, Date.now(), id);
  await syncOutcomeToSheet(id);
  return next;
}

// Re-reads the lead so the Sheet always gets the latest DB state (Sheet
// writes are queued per city in call order - see googleSheets.withCityLock),
// then best-effort re-syncs the WHOLE row with one [label] tag per outcome
// folded into Notes. Logs but never throws on a Sheets hiccup.
async function syncOutcomeToSheet(id) {
  const lead = db.prepare('SELECT * FROM leads WHERE id = ?').get(id);
  if (!lead) return;
  try {
    const result = await googleSheets.upsertLeadRow(lead.living_city, {
      dateTime: formatSheetDateTime(new Date(lead.created_at)),
      name: lead.name,
      phone: lead.phone,
      email: lead.email,
      cvLink: lead.cv_link,
      livingCity: lead.living_city,
      jobAppliedFor: lead.job_applied_for,
      sourceOffice: lead.source_office,
      channel: lead.channel,
      notes: composeNotesWithOutcome(lead.notes, outcomeLabelsFor(lead.interview_outcome)),
      interviewDate: lead.interview_date,
    });
    if (result?.rowNumber) {
      db.prepare('UPDATE leads SET sheet_row_number = ? WHERE id = ?').run(result.rowNumber, id);
    }
  } catch (err) {
    console.error(`[leads] Failed to sync interview outcome to Sheets for lead ${id}:`, err.message);
  }
}

// Admin-only (see routes/admin.js - lives below the requireAdmin gate).
// Permanently removes a candidate's application record. Deliberately does
// NOT touch the Google Sheet row or the conversation/chat history - those
// are separate, independent pieces of data (see deleteConversation in
// services/conversationsAdmin.js for the chat side).
function deleteLead(id) {
  const info = db.prepare('DELETE FROM leads WHERE id = ?').run(id);
  if (info.changes === 0) throw new Error('Lead not found.');
}

// Called from conversationsAdmin.deleteConversation, per explicit
// instruction: deleting a conversation/social chat also removes the
// matching candidate record(s) - which is what powers the Leads tab,
// Scheduled Interviews tab (leads WITH an interview_date), AND the
// Analytics Dashboard's totals/Recent Leads (all read straight from this
// same `leads` table) - so a single delete here correctly clears all three
// at once. `phone` may match more than one row (a candidate can have one
// lead PER living_city they applied under - UNIQUE(phone, living_city) - if
// they re-applied choosing a different city, all of them belong to the same
// underlying contact and must go together). A phone with no matching leads
// (never completed an application) is a silent no-op, not an error.
//
// Also removes each matching row from the Google Sheet, per explicit
// instruction: a chat deleted from the CRM should disappear from the Sheet
// too, not just locally. Best-effort - a Sheets hiccup is logged but never
// blocks the local delete, which has already happened by that point.
async function deleteLeadsByPhone(phone) {
  const matches = db.prepare('SELECT living_city FROM leads WHERE phone = ?').all(phone);
  db.prepare('DELETE FROM leads WHERE phone = ?').run(phone);
  for (const { living_city: city } of matches) {
    try {
      await googleSheets.deleteLeadRow(city, phone);
    } catch (err) {
      console.error(`[leads] Failed to delete Sheet row for ${phone} (${city}):`, err.message);
    }
  }
}

module.exports = {
  upsertLocalLead,
  findCompletedLead,
  findLeadByPhoneAndCity,
  listLeads,
  listInterviews,
  listUnscheduledLeads,
  listUniqueCandidates,
  normalizePhone,
  listInterviewsOnDate,
  updateInterviewDate,
  countInterviewsOnDate,
  setInterviewDone,
  setInterviewOutcome,
  setHrRemark,
  deleteLead,
  deleteLeadsByPhone,
  VALID_OUTCOMES,
  OUTCOME_LABELS,
  mergeInterviewOutcome,
  parseOutcomes,
};
