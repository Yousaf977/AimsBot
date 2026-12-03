const { db } = require('../db');

const TWO_DAYS_MS = 172_800_000; // per spec Section 4, exact figure given
const STAGES = Object.freeze({
  MAIN_MENU: 'MAIN_MENU',
  GENERAL_INFO_LOCATION: 'GENERAL_INFO_LOCATION',
  APPLY_ROLE: 'APPLY_ROLE',
  APPLY_NAME: 'APPLY_NAME',
  APPLY_PHONE: 'APPLY_PHONE',
  APPLY_EMAIL: 'APPLY_EMAIL',
  APPLY_CITY: 'APPLY_CITY',
  APPLY_CV: 'APPLY_CV',
  APPLY_CONFIRM: 'APPLY_CONFIRM',
  IDLE: 'IDLE',
});

// `contactId` is the unique key across ALL channels: the normalized phone
// number for WhatsApp (unchanged from before), or `messenger:<psid>` /
// `instagram:<igsid>` for those channels, since Messenger/Instagram never
// expose a real phone number the way WhatsApp does.
function loadOrCreate(contactId, channel, office) {
  const now = Date.now();
  let row = db.prepare('SELECT * FROM conversations WHERE contact_id = ?').get(contactId);

  if (!row) {
    db.prepare(
      `INSERT INTO conversations (contact_id, channel, office, stage, data, application_completed, created_at, last_active_at)
       VALUES (?, ?, ?, ?, '{}', 0, ?, ?)`
    ).run(contactId, channel, office, STAGES.MAIN_MENU, now, now);
    // inbound_phone_number_id is set separately by flowEngine.js right after
    // this, via save() - never set here, so it's correctly NULL (meaning
    // "this office's primary number") until the very first real WhatsApp
    // message actually says otherwise.
    row = db.prepare('SELECT * FROM conversations WHERE contact_id = ?').get(contactId);
    return { conversation: parseRow(row), wasReset: false, isNew: true };
  }

  const parsed = parseRow(row);
  const inactiveMs = now - parsed.last_active_at;

  if (inactiveMs > TWO_DAYS_MS) {
    // Reset to main menu per spec, but keep application_completed / collected
    // data so we never re-collect fields or lose the "already on file" fact.
    parsed.stage = STAGES.MAIN_MENU;
    save(parsed);
    return { conversation: parsed, wasReset: true, isNew: false };
  }

  return { conversation: parsed, wasReset: false, isNew: false };
}

function parseRow(row) {
  return {
    ...row,
    data: JSON.parse(row.data || '{}'),
    application_completed: !!row.application_completed,
  };
}

function save(conversation) {
  const now = Date.now();
  db.prepare(
    `UPDATE conversations
     SET channel = ?, office = ?, stage = ?, data = ?, application_completed = ?, completed_city = ?,
         human_takeover = CASE WHEN ? = 1 THEN 1 ELSE human_takeover END,
         escalation_pending = CASE WHEN ? = 1 THEN 1 ELSE escalation_pending END,
         unread = ?, inbound_phone_number_id = ?, last_active_at = ?
     WHERE contact_id = ?`
  // The bot only ever turns human_takeover / escalation_pending ON. Turning
  // them off is HR's job (inbox toggle / an HR reply), done with direct
  // UPDATEs - so a save from a bot reply that was already in flight must
  // never overwrite HR switching the bot off (or clearing an escalation)
  // with the stale value it loaded earlier.
  ).run(
    conversation.channel,
    conversation.office,
    conversation.stage,
    JSON.stringify(conversation.data || {}),
    conversation.application_completed ? 1 : 0,
    conversation.completed_city || null,
    conversation.human_takeover ? 1 : 0,
    conversation.escalation_pending ? 1 : 0,
    conversation.unread ? 1 : 0,
    conversation.inbound_phone_number_id || null,
    now,
    conversation.contact_id
  );
  conversation.last_active_at = now;
  return conversation;
}

// `waMessageId` is Meta's own message id ("wamid...") from the send
// response, when available (WhatsApp only - Messenger/Instagram sends don't
// get tick tracking, see routes/webhook.js statuses handling) - lets a later
// `statuses` webhook event update this exact row's delivery/read state.
function logMessage({ office, phone, direction, message, waMessageId = null }) {
  db.prepare(
    `INSERT INTO message_logs (ts, office, phone, direction, message, wa_message_id, status)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(Date.now(), office, phone, direction, message, waMessageId, direction === 'out' ? 'sent' : null);
}

// Called from routes/webhook.js for each entry in a `statuses` webhook
// payload - advances a message from 'sent' -> 'delivered' -> 'read' (or
// 'failed'). Silently a no-op if the message id isn't one we logged (e.g.
// logged before this column existed, or a status for some other reason we
// don't track) - never worth crashing the webhook handler over.
function updateMessageStatus(waMessageId, status, statusDetail) {
  db.prepare('UPDATE message_logs SET status = ?, status_detail = ? WHERE wa_message_id = ?').run(
    status,
    statusDetail || null,
    waMessageId
  );
}

module.exports = { STAGES, TWO_DAYS_MS, loadOrCreate, save, logMessage, updateMessageStatus };
