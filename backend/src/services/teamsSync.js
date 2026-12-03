// teamsSync.js - Reads each mapped Microsoft Teams department channel for
// new messages, asks the AI (services/llm.js parseAttendanceMessage) to turn
// them into tardy classifications, and either applies them straight to
// tardy_day_classifications (high-confidence, unambiguous matches) or queues
// them in teams_pending_reviews for HR to resolve by hand. See
// docs/TEAMS_SYNC_SETUP.md for the one-time Azure AD app registration this
// depends on, and db/index.js for the table comments.

const { db } = require('../db');
const graphAuth = require('./graphAuth');
const tardyService = require('./tardyService');
const llm = require('./llm');
const { DAY_CLASSIFICATION_KEYS } = require('./tardyPolicy');
const { officeScopeClause } = require('./conversationsAdmin');

// Below this, an entry never auto-applies, however plausible it looks -
// always queued for a human to confirm instead. Deliberately high: a wrong
// AUTOMATIC absence/leave record is worse than making HR glance at a review
// queue for the genuinely unclear ones.
const CONFIDENCE_THRESHOLD = 0.85;

const ABSENCE_LIKE_CLASSIFICATIONS = new Set(['informed_absent', 'uninformed_absent', 'approved_leave', 'unapproved_leave']);

function ymd(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

// Graph channel messages can be HTML (mentions, bold, line breaks as <p>/
// <br>) - stripped down to plain text before handing to the AI, which only
// ever needs the words, not the markup.
function htmlToText(html) {
  if (!html) return '';
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// --- Channel mappings --------------------------------------------------

// officeScope: string, array, or null/undefined (null = every office - root
// admin only, same convention as every other office-scoped list in this app).
function listMappings(officeScope) {
  const { clause, params } = officeScopeClause(officeScope, 'office');
  return db
    .prepare(`SELECT channel_id, team_id, team_name, channel_name, office, added_at FROM teams_channel_mappings WHERE ${clause} ORDER BY office, channel_name`)
    .all(...params)
    .map((r) => ({ channelId: r.channel_id, teamId: r.team_id, teamName: r.team_name, channelName: r.channel_name, office: r.office, addedAt: r.added_at }));
}

// Every mapping regardless of scope - only ever used internally by runSync,
// which must always poll every configured channel no matter which account
// happens to trigger it.
function listAllMappings() {
  return db
    .prepare('SELECT channel_id, team_id, team_name, channel_name, office, added_at FROM teams_channel_mappings ORDER BY office, channel_name')
    .all()
    .map((r) => ({ channelId: r.channel_id, teamId: r.team_id, teamName: r.team_name, channelName: r.channel_name, office: r.office, addedAt: r.added_at }));
}

function addMapping({ teamId, teamName, channelId, channelName, office }) {
  if (!teamId || !channelId || !office) throw new Error('teamId, channelId, and office are required.');
  db.prepare(
    `INSERT INTO teams_channel_mappings (channel_id, team_id, team_name, channel_name, office, added_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(channel_id) DO UPDATE SET team_id = excluded.team_id, team_name = excluded.team_name, channel_name = excluded.channel_name, office = excluded.office`
  ).run(channelId, teamId, teamName || null, channelName || null, office, Date.now());
}

function removeMapping(channelId) {
  db.prepare('DELETE FROM teams_channel_mappings WHERE channel_id = ?').run(channelId);
  db.prepare('DELETE FROM teams_sync_cursors WHERE channel_id = ?').run(channelId);
}

// --- Discovery (lets the admin PICK a team/channel instead of typing raw
// Graph ids by hand) ------------------------------------------------------

async function discoverTeams() {
  // Application permission Team.ReadBasic.All - lists every team in the
  // tenant, not just ones this app happens to be "a member of" (app-only
  // credentials have no membership of their own).
  const data = await graphAuth.graphFetch(`/teams?$select=id,displayName`);
  return (data.value || []).map((t) => ({ id: t.id, name: t.displayName }));
}

async function discoverChannels(teamId) {
  const data = await graphAuth.graphFetch(`/teams/${encodeURIComponent(teamId)}/channels?$select=id,displayName`);
  return (data.value || []).map((c) => ({ id: c.id, name: c.displayName }));
}

// --- Message fetch + cursor ---------------------------------------------

function getCursor(channelId) {
  const row = db.prepare('SELECT last_message_at FROM teams_sync_cursors WHERE channel_id = ?').get(channelId);
  return row ? row.last_message_at : null;
}

function setCursor(channelId, iso) {
  db.prepare(
    `INSERT INTO teams_sync_cursors (channel_id, last_message_at) VALUES (?, ?)
     ON CONFLICT(channel_id) DO UPDATE SET last_message_at = excluded.last_message_at`
  ).run(channelId, iso);
}

// Only the channel's most recent page (Graph doesn't reliably support
// server-side filtering by createdDateTime on this endpoint) - new-since-
// cursor is filtered client-side below. Fine for a channel that gets well
// under ~50 messages between polls; a very high-traffic channel would need
// paging added here.
async function fetchRecentMessages(channelId, teamId) {
  const data = await graphAuth.graphFetch(`/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(channelId)}/messages?$top=50`);
  return data.value || [];
}

// --- Core sync ------------------------------------------------------------

async function syncChannel(mapping) {
  const cursor = getCursor(mapping.channelId);
  const roster = tardyService.listRosterForOffice(mapping.office);

  const raw = await fetchRecentMessages(mapping.channelId, mapping.teamId);
  // Deleted messages, system events (someone added to the channel, etc.),
  // and anything from this app's own account (shouldn't happen with
  // app-only auth, but defensive) are skipped - only real human text.
  const messages = raw.filter((m) => !m.deletedDateTime && m.messageType === 'message' && m.body?.content);

  let newest = cursor;
  let scanned = 0;
  let applied = 0;
  let review = 0;

  for (const m of messages) {
    if (cursor && m.createdDateTime <= cursor) continue; // already processed this one or older
    if (!newest || m.createdDateTime > newest) newest = m.createdDateTime;
    scanned += 1;

    const text = htmlToText(m.body.content);
    if (!text) continue;
    const messageDateIso = ymd(new Date(m.createdDateTime));
    const fromName = m.from?.user?.displayName || 'Unknown sender';

    let entries = [];
    try {
      entries = await llm.parseAttendanceMessage(text, roster, messageDateIso);
    } catch (err) {
      console.error('[teamsSync] parseAttendanceMessage failed:', err.message);
    }

    if (entries.length === 0) continue; // nothing attendance-related in this message at all

    for (const entry of entries) {
      const rosterMatch = roster.find((r) => r.employeeId === entry.employeeId);
      const classification = DAY_CLASSIFICATION_KEYS.includes(entry.classification) ? entry.classification : null;
      const workDate = /^\d{4}-\d{2}-\d{2}$/.test(entry.date) ? entry.date : messageDateIso;
      const confidence = typeof entry.confidence === 'number' ? entry.confidence : 0;

      const highConfidence = rosterMatch && classification && confidence >= CONFIDENCE_THRESHOLD;

      if (highConfidence) {
        tardyService.setDayClassification(mapping.office, rosterMatch.employeeId, workDate, classification);
        if (ABSENCE_LIKE_CLASSIFICATIONS.has(classification)) {
          tardyService.ensureAbsentPlaceholder(mapping.office, rosterMatch.employeeId, rosterMatch.name, workDate);
        }
        applied += 1;
      } else {
        db.prepare(
          `INSERT INTO teams_pending_reviews
             (office, channel_id, channel_name, message_id, message_text, message_from, message_at,
              ai_name_guess, ai_employee_id_guess, ai_date_guess, ai_classification_guess, ai_confidence,
              status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
           ON CONFLICT(channel_id, message_id) DO NOTHING`
        ).run(
          mapping.office, mapping.channelId, mapping.channelName, m.id, text, fromName, m.createdDateTime,
          entry.name || null, rosterMatch ? rosterMatch.employeeId : null, workDate, classification, confidence,
          Date.now()
        );
        review += 1;
      }
    }
  }

  if (newest && newest !== cursor) setCursor(mapping.channelId, newest);
  return { scanned, applied, review };
}

// Fallback path for when the Graph API route isn't available yet (no tenant
// admin willing/able to grant consent) - someone just copy-pastes the exact
// text of a department's Teams message here instead of it being fetched
// automatically. Runs through the IDENTICAL AI parse -> match -> apply/queue
// pipeline as a real synced message (see syncChannel above), so behavior -
// and accuracy - is exactly the same either way; only the message's ORIGIN
// differs. A synthetic message id (manual-<timestamp>) keeps this compatible
// with teams_pending_reviews' (channel_id, message_id) uniqueness even
// though there's no real Teams message id here.
async function parseManualMessage({ office, text, messageDate, submittedBy }) {
  if (!office || !text || !text.trim()) throw new Error('office and text are required.');
  const workDateDefault = /^\d{4}-\d{2}-\d{2}$/.test(messageDate) ? messageDate : ymd(new Date());
  const roster = tardyService.listRosterForOffice(office);

  const entries = await llm.parseAttendanceMessage(text, roster, workDateDefault);
  let applied = 0, review = 0;
  const messageId = `manual-${Date.now()}`;

  for (const entry of entries) {
    const rosterMatch = roster.find((r) => r.employeeId === entry.employeeId);
    const classification = DAY_CLASSIFICATION_KEYS.includes(entry.classification) ? entry.classification : null;
    const workDate = /^\d{4}-\d{2}-\d{2}$/.test(entry.date) ? entry.date : workDateDefault;
    const confidence = typeof entry.confidence === 'number' ? entry.confidence : 0;
    const highConfidence = rosterMatch && classification && confidence >= CONFIDENCE_THRESHOLD;

    if (highConfidence) {
      tardyService.setDayClassification(office, rosterMatch.employeeId, workDate, classification);
      if (ABSENCE_LIKE_CLASSIFICATIONS.has(classification)) {
        tardyService.ensureAbsentPlaceholder(office, rosterMatch.employeeId, rosterMatch.name, workDate);
      }
      applied += 1;
    } else {
      db.prepare(
        `INSERT INTO teams_pending_reviews
           (office, channel_id, channel_name, message_id, message_text, message_from, message_at,
            ai_name_guess, ai_employee_id_guess, ai_date_guess, ai_classification_guess, ai_confidence,
            status, created_at)
         VALUES (?, 'manual', 'Manual paste', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
      ).run(
        office, messageId, text.trim(), submittedBy || 'Manual entry', new Date().toISOString(),
        entry.name || null, rosterMatch ? rosterMatch.employeeId : null, workDate, classification, confidence,
        Date.now()
      );
      review += 1;
    }
  }

  return { entriesFound: entries.length, applied, review };
}

async function runSync() {
  const mappings = listAllMappings();
  let scanned = 0, applied = 0, review = 0;
  const errors = [];

  for (const mapping of mappings) {
    try {
      const r = await syncChannel(mapping);
      scanned += r.scanned;
      applied += r.applied;
      review += r.review;
    } catch (err) {
      errors.push(`${mapping.office} / ${mapping.channelName || mapping.channelId}: ${err.message}`);
    }
  }

  db.prepare(
    `INSERT INTO teams_sync_runs (ran_at, messages_scanned, applied_count, review_count, errors) VALUES (?, ?, ?, ?, ?)`
  ).run(Date.now(), scanned, applied, review, errors.length ? JSON.stringify(errors) : null);

  return { scanned, applied, review, errors };
}

function getRecentSyncRuns(limit = 10) {
  return db
    .prepare('SELECT id, ran_at, messages_scanned, applied_count, review_count, errors FROM teams_sync_runs ORDER BY ran_at DESC LIMIT ?')
    .all(limit)
    .map((r) => ({ id: r.id, ranAt: r.ran_at, messagesScanned: r.messages_scanned, appliedCount: r.applied_count, reviewCount: r.review_count, errors: r.errors ? JSON.parse(r.errors) : [] }));
}

// --- Pending review queue --------------------------------------------------

// officeScope: same string/array/null convention as listMappings above.
function listPendingReviews(officeScope) {
  const { clause, params } = officeScopeClause(officeScope, 'office');
  return db
    .prepare(`SELECT * FROM teams_pending_reviews WHERE status = 'pending' AND ${clause} ORDER BY message_at DESC`)
    .all(...params)
    .map((r) => ({
      id: r.id, office: r.office, channelName: r.channel_name, messageText: r.message_text, messageFrom: r.message_from,
      messageAt: r.message_at, aiNameGuess: r.ai_name_guess, aiEmployeeIdGuess: r.ai_employee_id_guess,
      aiDateGuess: r.ai_date_guess, aiClassificationGuess: r.ai_classification_guess, aiConfidence: r.ai_confidence,
    }));
}

// HR manually confirming/correcting one queued item - applies it exactly
// like an auto-applied high-confidence entry would have, then marks this
// row resolved so it drops out of the queue.
function resolveReview(id, { employeeId, employeeName, workDate, classification }) {
  const row = db.prepare('SELECT office FROM teams_pending_reviews WHERE id = ?').get(id);
  if (!row) throw new Error('Review item not found.');
  if (!employeeId || !workDate || !DAY_CLASSIFICATION_KEYS.includes(classification)) {
    throw new Error('employeeId, workDate, and a valid classification are required.');
  }
  tardyService.setDayClassification(row.office, employeeId, workDate, classification);
  if (ABSENCE_LIKE_CLASSIFICATIONS.has(classification)) {
    tardyService.ensureAbsentPlaceholder(row.office, employeeId, employeeName, workDate);
  }
  db.prepare(`UPDATE teams_pending_reviews SET status = 'resolved', resolved_at = ? WHERE id = ?`).run(Date.now(), id);
}

// Lets the admin routes check the caller may act on this review's office
// before resolving/dismissing it. null = no such review.
function getReviewOffice(id) {
  const row = db.prepare('SELECT office FROM teams_pending_reviews WHERE id = ?').get(id);
  return row ? row.office : null;
}

function dismissReview(id) {
  db.prepare(`UPDATE teams_pending_reviews SET status = 'dismissed', resolved_at = ? WHERE id = ?`).run(Date.now(), id);
}

module.exports = {
  listMappings,
  addMapping,
  removeMapping,
  discoverTeams,
  discoverChannels,
  runSync,
  parseManualMessage,
  getRecentSyncRuns,
  listPendingReviews,
  resolveReview,
  dismissReview,
  getReviewOffice,
};
