// Verifies calls-field webhook events flow correctly through the real
// Express webhook route: an inbound "connect" event creates a `calls` row
// and broadcasts incoming_call; a call_permission_reply message updates
// permission state and is NEVER routed through the bot's normal reply flow.

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-callswebhook-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;
process.env.GROQ_API_KEY = '';

const express = require('express');
const { db, setConfig } = require('../src/db');
const whatsapp = require('../src/services/whatsapp');
const llm = require('../src/services/llm');
const callSignaling = require('../src/services/callSignaling');
const callsAdmin = require('../src/services/callsAdmin');
const webhookRouter = require('../src/routes/webhook');

whatsapp.sendText = async () => ({ messages: [{ id: 'mock' }] });
whatsapp.sendInteractiveButtons = async () => ({ messages: [{ id: 'mock' }] });
whatsapp.sendInteractiveList = async () => ({ messages: [{ id: 'mock' }] });
whatsapp.terminateCall = async () => ({});
whatsapp.rejectCall = async () => ({});
whatsapp.preAcceptCall = async () => ({});
whatsapp.acceptCall = async () => ({});
llm.answerFromKnowledgeBase = async () => 'NOT_RELEVANT';
llm.classifyTone = async () => ({ abusive: false });

const broadcasts = []; // call_answered/call_ended/call_permission_updated - still office-wide
const hrBroadcasts = []; // incoming_call only - HR-only now, see callSignaling.broadcastIncomingCallToHR
callSignaling.broadcastToOffice = (office, message) => broadcasts.push({ office, message });
callSignaling.broadcastIncomingCallToHR = (office, message) => hrBroadcasts.push({ office, message });

for (const city of ['Faisalabad', 'Lahore', 'Islamabad']) {
  db.prepare('UPDATE offices SET phone_number_id = ?, access_token = ? WHERE city = ?').run(
    `pnid-${city}`,
    `token-${city}`,
    city
  );
}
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
  try {
    fs.unlinkSync(tmpDbPath);
    fs.unlinkSync(`${tmpDbPath}-wal`);
    fs.unlinkSync(`${tmpDbPath}-shm`);
  } catch {
    /* best effort cleanup */
  }
});

function callsWebhookPayload(phoneNumberId, call) {
  return {
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ value: { metadata: { phone_number_id: phoneNumberId }, calls: [call] } }] }],
  };
}

function permissionReplyPayload(phoneNumberId, from, reply) {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        changes: [
          {
            value: {
              metadata: { phone_number_id: phoneNumberId },
              messages: [{ from, type: 'interactive', interactive: { type: 'call_permission_reply', call_permission_reply: reply } }],
            },
          },
        ],
      },
    ],
  };
}

async function post(body) {
  const res = await fetch(`${baseUrl}/api/webhook/whatsapp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.status;
}

function settle() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('an inbound "connect" call event creates a ringing call row and broadcasts incoming_call to HR only (not the office-wide broadcast)', async () => {
  const status = await post(
    callsWebhookPayload('pnid-Faisalabad', {
      id: 'wacid.test1',
      from: '923004445555',
      to: 'pnid-Faisalabad',
      event: 'connect',
      direction: 'USER_INITIATED',
      timestamp: String(Math.floor(Date.now() / 1000)),
      session: { sdp_type: 'offer', sdp: 'fake-sdp-offer' },
    })
  );
  assert.equal(status, 200);
  await settle();

  const row = db.prepare('SELECT * FROM calls WHERE wa_call_id = ?').get('wacid.test1');
  assert.ok(row);
  assert.equal(row.office, 'Faisalabad');
  assert.equal(row.contact_id, '+923004445555');
  assert.equal(row.direction, 'inbound');
  assert.equal(row.status, 'ringing');

  const last = hrBroadcasts[hrBroadcasts.length - 1];
  assert.ok(last, 'incoming_call must go through broadcastIncomingCallToHR, not broadcastToOffice');
  assert.equal(last.office, 'Faisalabad');
  assert.equal(last.message.type, 'incoming_call');
  assert.equal(last.message.waCallId, 'wacid.test1');
  assert.equal(last.message.sdpOffer, 'fake-sdp-offer');

  assert.ok(
    !broadcasts.some((b) => b.message.type === 'incoming_call'),
    'incoming_call must never go out through the office-wide (admin-inclusive) broadcast'
  );
});

test('a terminate event for an inbound call that was NEVER answered (no connected_at) marks it missed, not ended - so HR can spot and call back', async () => {
  await post(
    callsWebhookPayload('pnid-Faisalabad', {
      id: 'wacid.test2',
      from: '923004445556',
      event: 'connect',
      direction: 'USER_INITIATED',
      session: { sdp_type: 'offer', sdp: 'x' },
    })
  );
  await settle();

  await post(callsWebhookPayload('pnid-Faisalabad', { id: 'wacid.test2', event: 'terminate' }));
  await settle();

  const row = db.prepare('SELECT * FROM calls WHERE wa_call_id = ?').get('wacid.test2');
  assert.equal(row.status, 'missed');
  assert.ok(row.ended_at);
  assert.equal(row.connected_at, null);

  const last = broadcasts[broadcasts.length - 1];
  assert.equal(last.message.type, 'call_ended');
  assert.equal(last.message.waCallId, 'wacid.test2');
  assert.equal(last.message.status, 'missed');
});

test('a terminate event for an inbound call that WAS answered (connected_at already set) still marks it ended, not missed', async () => {
  await post(
    callsWebhookPayload('pnid-Faisalabad', {
      id: 'wacid.test2b',
      from: '923004445557',
      event: 'connect',
      direction: 'USER_INITIATED',
      session: { sdp_type: 'offer', sdp: 'x' },
    })
  );
  await settle();

  // Simulates HR clicking Answer (see callsAdmin.acceptInboundCall, which sets
  // this directly - reached here by writing the same column the real accept
  // flow would have set by this point).
  db.prepare("UPDATE calls SET connected_at = ? WHERE wa_call_id = ?").run(Date.now(), 'wacid.test2b');

  await post(callsWebhookPayload('pnid-Faisalabad', { id: 'wacid.test2b', event: 'terminate' }));
  await settle();

  const row = db.prepare('SELECT * FROM calls WHERE wa_call_id = ?').get('wacid.test2b');
  assert.equal(row.status, 'ended');
  assert.ok(row.ended_at);
});

test('HR hanging up a call they answered is labeled "hangup", not "ended" or "missed"', async () => {
  await post(
    callsWebhookPayload('pnid-Faisalabad', {
      id: 'wacid.test2c',
      from: '923004445558',
      event: 'connect',
      direction: 'USER_INITIATED',
      session: { sdp_type: 'offer', sdp: 'x' },
    })
  );
  await settle();

  await callsAdmin.acceptInboundCall('wacid.test2c', 'Faisalabad', 'fake-answer-sdp');
  await callsAdmin.hangupCall('wacid.test2c', 'Faisalabad');

  const row = db.prepare('SELECT * FROM calls WHERE wa_call_id = ?').get('wacid.test2c');
  assert.equal(row.status, 'hangup');
  assert.ok(row.connected_at);
  assert.ok(row.ended_at);
});

test('a webhook terminate event arriving AFTER HR already hung up must not relabel the call back to missed/ended', async () => {
  await post(
    callsWebhookPayload('pnid-Faisalabad', {
      id: 'wacid.test2d',
      from: '923004445559',
      event: 'connect',
      direction: 'USER_INITIATED',
      session: { sdp_type: 'offer', sdp: 'x' },
    })
  );
  await settle();

  await callsAdmin.acceptInboundCall('wacid.test2d', 'Faisalabad', 'fake-answer-sdp');
  await callsAdmin.hangupCall('wacid.test2d', 'Faisalabad');

  // A late/duplicate webhook signal for the same call, after it's already
  // been finalized by HR's own action above - this must be a no-op.
  await post(callsWebhookPayload('pnid-Faisalabad', { id: 'wacid.test2d', event: 'terminate' }));
  await settle();

  const row = db.prepare('SELECT * FROM calls WHERE wa_call_id = ?').get('wacid.test2d');
  assert.equal(row.status, 'hangup');
});

test('a webhook terminate event arriving AFTER HR already declined must not relabel the call back to missed', async () => {
  await post(
    callsWebhookPayload('pnid-Faisalabad', {
      id: 'wacid.test2e',
      from: '923004445560',
      event: 'connect',
      direction: 'USER_INITIATED',
      session: { sdp_type: 'offer', sdp: 'x' },
    })
  );
  await settle();

  await callsAdmin.rejectInboundCall('wacid.test2e', 'Faisalabad');
  await post(callsWebhookPayload('pnid-Faisalabad', { id: 'wacid.test2e', event: 'terminate' }));
  await settle();

  const row = db.prepare('SELECT * FROM calls WHERE wa_call_id = ?').get('wacid.test2e');
  assert.equal(row.status, 'rejected');
});

test('an event for a completely unknown call id is ignored, not crashed on', async () => {
  const status = await post(callsWebhookPayload('pnid-Faisalabad', { id: 'wacid.never-seen', event: 'terminate' }));
  assert.equal(status, 200); // webhook always 200s immediately regardless
  await settle(); // the async handler logging a warning should not throw
});

test('a call_permission_reply message updates permission state and is intercepted before reaching the bot', async () => {
  const from = '923007778888';
  const sentBefore = [];
  whatsapp.sendText = async (city, to, body) => {
    sentBefore.push({ city, to, body });
    return { messages: [{ id: 'mock' }] };
  };

  const status = await post(
    permissionReplyPayload('pnid-Lahore', from, { response: 'accept', is_permanent: true })
  );
  assert.equal(status, 200);
  await settle();

  // The bot must NOT have replied to this as if it were a normal chat
  // message (no menu/fallback text sent to this contact).
  assert.equal(sentBefore.length, 0);

  const row = db.prepare('SELECT * FROM call_permissions WHERE office = ? AND contact_id = ?').get('Lahore', '+923007778888');
  assert.equal(row.status, 'granted');
  assert.equal(row.is_permanent, 1);

  const last = broadcasts[broadcasts.length - 1];
  assert.equal(last.message.type, 'call_permission_updated');
  assert.equal(last.message.contactId, '+923007778888');
});
