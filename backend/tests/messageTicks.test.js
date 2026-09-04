// WhatsApp-style sent/delivered/read ticks: covers state.js logMessage
// storing Meta's wa_message_id + a 'sent' default for outbound rows,
// updateMessageStatus advancing it, and the real webhook `statuses` field
// (delivery/read receipts) updating the right row end-to-end through the
// actual Express webhook route.

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-ticks-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;
process.env.GROQ_API_KEY = '';

const { db, setConfig } = require('../src/db');
const { logMessage, updateMessageStatus } = require('../src/conversation/state');
const conversationsAdmin = require('../src/services/conversationsAdmin');
const whatsapp = require('../src/services/whatsapp');

whatsapp.sendText = async () => ({ messages: [{ id: 'wamid.TEXT123' }] });
whatsapp.uploadMedia = async () => 'MEDIA_ID_1';
whatsapp.sendMediaMessage = async () => ({ messages: [{ id: 'wamid.MEDIA456' }] });

for (const city of ['Faisalabad']) {
  db.prepare('UPDATE offices SET phone_number_id = ?, access_token = ? WHERE city = ?').run(
    `pnid-${city}`,
    `token-${city}`,
    city
  );
}
const now = Date.now();
db.prepare(
  `INSERT INTO conversations (contact_id, channel, office, stage, data, application_completed, created_at, last_active_at)
   VALUES (?, 'whatsapp', 'Faisalabad', 'MAIN_MENU', '{}', 0, ?, ?)`
).run('+923005551234', now, now);

test.after(() => {
  try {
    fs.unlinkSync(tmpDbPath);
    fs.unlinkSync(`${tmpDbPath}-wal`);
    fs.unlinkSync(`${tmpDbPath}-shm`);
  } catch {
    /* best effort cleanup */
  }
});

test('logMessage stores wa_message_id and defaults outbound status to "sent"', () => {
  logMessage({ office: 'Faisalabad', phone: '+923005551234', direction: 'out', message: 'hi there', waMessageId: 'wamid.ABC' });
  const row = db.prepare('SELECT * FROM message_logs WHERE wa_message_id = ?').get('wamid.ABC');
  assert.ok(row);
  assert.equal(row.status, 'sent');
});

test('an inbound message never gets a "sent" status stamped on it', () => {
  logMessage({ office: 'Faisalabad', phone: '+923005551234', direction: 'in', message: 'candidate reply' });
  const row = db
    .prepare("SELECT * FROM message_logs WHERE phone = ? AND direction = 'in' ORDER BY id DESC LIMIT 1")
    .get('+923005551234');
  assert.equal(row.status, null);
  assert.equal(row.wa_message_id, null);
});

test('updateMessageStatus advances a row from sent to delivered to read', () => {
  logMessage({ office: 'Faisalabad', phone: '+923005551234', direction: 'out', message: 'progress check', waMessageId: 'wamid.PROGRESS' });
  updateMessageStatus('wamid.PROGRESS', 'delivered');
  assert.equal(db.prepare('SELECT status FROM message_logs WHERE wa_message_id = ?').get('wamid.PROGRESS').status, 'delivered');
  updateMessageStatus('wamid.PROGRESS', 'read');
  assert.equal(db.prepare('SELECT status FROM message_logs WHERE wa_message_id = ?').get('wamid.PROGRESS').status, 'read');
});

test('updateMessageStatus for an unknown/never-logged id is a harmless no-op', () => {
  assert.doesNotThrow(() => updateMessageStatus('wamid.never-logged', 'read'));
});

test('sendHumanReply captures the real WhatsApp message id so it can be tracked for ticks', async () => {
  await conversationsAdmin.sendHumanReply('+923005551234', 'Faisalabad', 'a human reply');
  const row = db
    .prepare("SELECT * FROM message_logs WHERE phone = ? AND direction = 'out' ORDER BY id DESC LIMIT 1")
    .get('+923005551234');
  assert.equal(row.wa_message_id, 'wamid.TEXT123');
  assert.equal(row.status, 'sent');
});

test('sendHumanMediaReply also captures the WhatsApp message id', async () => {
  await conversationsAdmin.sendHumanMediaReply('+923005551234', 'Faisalabad', {
    buffer: Buffer.from('fake-bytes'),
    mimeType: 'image/png',
    filename: 'x.png',
    type: 'image',
  });
  const row = db
    .prepare("SELECT * FROM message_logs WHERE phone = ? AND direction = 'out' ORDER BY id DESC LIMIT 1")
    .get('+923005551234');
  assert.equal(row.wa_message_id, 'wamid.MEDIA456');
  assert.equal(row.status, 'sent');
});

test('getThread exposes status to the dashboard for outbound messages', () => {
  const thread = conversationsAdmin.getThread('+923005551234', 'Faisalabad');
  const lastOut = [...thread].reverse().find((m) => m.direction === 'out');
  assert.equal(lastOut.status, 'sent');
});

// --- Full webhook round trip for a real delivery/read receipt ---------------

const express = require('express');
const webhookRouter = require('../src/routes/webhook');
const llm = require('../src/services/llm');
llm.answerFromKnowledgeBase = async () => 'NOT_RELEVANT';
llm.classifyTone = async () => ({ abusive: false });
setConfig('verify_token', 'test-verify-token');

const app = express();
app.use(express.json());
app.use('/api/webhook', webhookRouter);

let server;
let baseUrl;

test.before(async () => {
  server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

function statusWebhookPayload(phoneNumberId, statusUpdate) {
  return {
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ value: { metadata: { phone_number_id: phoneNumberId }, statuses: [statusUpdate] } }] }],
  };
}

function settle() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('a real "delivered" status webhook event updates the matching message_logs row end-to-end', async () => {
  logMessage({ office: 'Faisalabad', phone: '+923005551234', direction: 'out', message: 'webhook target', waMessageId: 'wamid.WEBHOOKTEST' });

  const res = await fetch(`${baseUrl}/api/webhook/whatsapp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(
      statusWebhookPayload('pnid-Faisalabad', { id: 'wamid.WEBHOOKTEST', status: 'delivered', timestamp: String(Math.floor(Date.now() / 1000)) })
    ),
  });
  assert.equal(res.status, 200);
  await settle();

  assert.equal(db.prepare('SELECT status FROM message_logs WHERE wa_message_id = ?').get('wamid.WEBHOOKTEST').status, 'delivered');
});

test('a "read" status event following "delivered" advances the same row further', async () => {
  await fetch(`${baseUrl}/api/webhook/whatsapp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(statusWebhookPayload('pnid-Faisalabad', { id: 'wamid.WEBHOOKTEST', status: 'read' })),
  });
  await settle();
  assert.equal(db.prepare('SELECT status FROM message_logs WHERE wa_message_id = ?').get('wamid.WEBHOOKTEST').status, 'read');
});

test('a statuses event for an unknown phone_number_id or malformed entry does not crash the webhook', async () => {
  const res = await fetch(`${baseUrl}/api/webhook/whatsapp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(statusWebhookPayload('pnid-unknown-office', { id: 'wamid.X', status: 'sent' })),
  });
  assert.equal(res.status, 200);
  await settle();
});

// --- New: a 'failed' status carries Meta's real reason, not just a bare flag ---
// (e.g. the genuine 24-hour customer-service-window restriction - previously
// only the bare 'failed' status was kept, with no way to tell WHY without
// server access, which read as a mystery/office-specific bug in practice.)

test('updateMessageStatus stores the optional status_detail alongside the status', () => {
  logMessage({ office: 'Faisalabad', phone: '+923005551234', direction: 'out', message: 'late reply attempt', waMessageId: 'wamid.FAILDETAIL' });
  updateMessageStatus('wamid.FAILDETAIL', 'failed', 'Message failed to send because more than 24 hours have passed since the customer last replied');

  const row = db.prepare('SELECT status, status_detail FROM message_logs WHERE wa_message_id = ?').get('wamid.FAILDETAIL');
  assert.equal(row.status, 'failed');
  assert.match(row.status_detail, /24 hours/);
});

test('getThread exposes status_detail to the dashboard so a failed send is self-explanatory', () => {
  const thread = conversationsAdmin.getThread('+923005551234', 'Faisalabad');
  const failed = thread.find((m) => m.status === 'failed');
  assert.ok(failed);
  assert.match(failed.status_detail, /24 hours/);
});

test('a real "failed" status webhook event with Meta\'s errors array captures the error title as status_detail', async () => {
  logMessage({ office: 'Faisalabad', phone: '+923005551234', direction: 'out', message: 'webhook fail target', waMessageId: 'wamid.WEBHOOKFAIL' });

  const res = await fetch(`${baseUrl}/api/webhook/whatsapp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(
      statusWebhookPayload('pnid-Faisalabad', {
        id: 'wamid.WEBHOOKFAIL',
        status: 'failed',
        errors: [{ code: 131047, title: 'Message failed to send because more than 24 hours have passed since the customer last replied' }],
      })
    ),
  });
  assert.equal(res.status, 200);
  await settle();

  const row = db.prepare('SELECT status, status_detail FROM message_logs WHERE wa_message_id = ?').get('wamid.WEBHOOKFAIL');
  assert.equal(row.status, 'failed');
  assert.match(row.status_detail, /24 hours/);
});

test('a "failed" status with no errors array still just stores status, without crashing', async () => {
  logMessage({ office: 'Faisalabad', phone: '+923005551234', direction: 'out', message: 'webhook fail no detail', waMessageId: 'wamid.WEBHOOKFAILNODETAIL' });

  const res = await fetch(`${baseUrl}/api/webhook/whatsapp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(statusWebhookPayload('pnid-Faisalabad', { id: 'wamid.WEBHOOKFAILNODETAIL', status: 'failed' })),
  });
  assert.equal(res.status, 200);
  await settle();

  const row = db.prepare('SELECT status, status_detail FROM message_logs WHERE wa_message_id = ?').get('wamid.WEBHOOKFAILNODETAIL');
  assert.equal(row.status, 'failed');
  assert.equal(row.status_detail, null);
});
