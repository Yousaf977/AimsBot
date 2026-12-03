const { db } = require('../db');

// A defensive cap independent of whatever the webhook layer already does
// (see routes/webhook.js MAX_MESSAGE_TEXT_LENGTH) - this function has its
// own callers/tests, so it shouldn't silently trust every caller to have
// already truncated. Without this, a single oversized inbound message (a
// malformed/malicious payload, or even a genuine but huge attachment
// caption) balloons every GET /learning/unanswered response by however many
// megabytes that one row weighs - found live during testing: a leftover
// 4-million-character row was bloating that endpoint's response.
const MAX_QUESTION_LENGTH = 2000;

// Logs a question the bot could NOT answer (both the LLM and the local
// keyword fallback returned NOT_RELEVANT) so it shows up in the Admin
// Panel's Learning Center for a human to review and teach the bot the
// correct answer - see routes/admin.js's /learning routes.
function logUnanswered({ channel, contactId, question }) {
  if (!question || !question.trim()) return;
  const trimmed = question.trim().slice(0, MAX_QUESTION_LENGTH);
  const now = Date.now();
  db.prepare(
    `INSERT INTO unanswered_questions (ts, channel, contact_id, question, status, created_at)
     VALUES (?, ?, ?, ?, 'open', ?)`
  ).run(now, channel, contactId || null, trimmed, now);
}

// Learning from HR's own replies: when HR answers a chat manually, the most
// recent still-open question that candidate asked (last 7 days) gets HR's
// reply attached as its suggested answer. It is NOT taught automatically -
// a reply may be personal ("your interview is tomorrow") - HR approves it
// in the Learning Center with one click.
const SUGGESTION_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function attachHrReplyAsSuggestion(contactId, answer, by) {
  if (!contactId || !answer || !answer.trim()) return;
  const row = db
    .prepare(
      `SELECT id FROM unanswered_questions
       WHERE contact_id = ? AND status = 'open' AND (suggested_answer IS NULL OR suggested_answer = '') AND ts >= ?
       ORDER BY id DESC LIMIT 1`
    )
    .get(contactId, Date.now() - SUGGESTION_WINDOW_MS);
  if (!row) return;
  db.prepare('UPDATE unanswered_questions SET suggested_answer = ?, suggested_by = ? WHERE id = ?').run(
    answer.trim().slice(0, MAX_QUESTION_LENGTH),
    by || null,
    row.id
  );
}

function listUnanswered({ status = 'open' } = {}) {
  return db
    .prepare('SELECT * FROM unanswered_questions WHERE status = ? ORDER BY id DESC')
    .all(status);
}

function dismissUnanswered(id) {
  db.prepare("UPDATE unanswered_questions SET status = 'dismissed' WHERE id = ?").run(id);
}

function resolveUnanswered(id) {
  db.prepare("UPDATE unanswered_questions SET status = 'resolved' WHERE id = ?").run(id);
}

function listFaqs() {
  return db.prepare('SELECT * FROM custom_faqs ORDER BY id DESC').all();
}

// Adding a FAQ is always an explicit admin action (from the dashboard) -
// never triggered automatically from candidate messages, so a candidate
// can't plant a bogus "fact" just by phrasing a message a certain way.
function addFaq({ question, answer }) {
  const now = Date.now();
  const info = db
    .prepare('INSERT INTO custom_faqs (question, answer, created_at) VALUES (?, ?, ?)')
    .run(question.trim(), answer.trim(), now);
  return db.prepare('SELECT * FROM custom_faqs WHERE id = ?').get(info.lastInsertRowid);
}

function deleteFaq(id) {
  db.prepare('DELETE FROM custom_faqs WHERE id = ?').run(id);
}

module.exports = { logUnanswered, attachHrReplyAsSuggestion, listUnanswered, dismissUnanswered, resolveUnanswered, listFaqs, addFaq, deleteFaq };
