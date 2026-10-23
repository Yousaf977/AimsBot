// Verifies the WhatsApp interactive-message round trip end-to-end through
// the real Express webhook route: a tapped reply button's payload shape
// (entry[].changes[].value.messages[0].interactive.button_reply) gets
// parsed and normalized into the same plain text the existing conversation
// logic already understands, and the outgoing menu that follows is sent as
// interactive buttons/list rather than plain text where one applies.

const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-webhook-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;
process.env.GROQ_API_KEY = '';

const express = require('express');
const { db, setConfig } = require('../src/db');
const whatsapp = require('../src/services/whatsapp');
const llm = require('../src/services/llm');
const webhookRouter = require('../src/routes/webhook');

const sentCalls = []; // { kind: 'text'|'buttons'|'list', ...payload }
whatsapp.sendText = async (city, to, body) => {
  sentCalls.push({ kind: 'text', city, to, body });
  return { messages: [{ id: 'mock' }] };
};
whatsapp.sendInteractiveButtons = async (city, to, payload) => {
  sentCalls.push({ kind: 'buttons', city, to, ...payload });
  return { messages: [{ id: 'mock' }] };
};
whatsapp.sendInteractiveList = async (city, to, payload) => {
  sentCalls.push({ kind: 'list', city, to, ...payload });
  return { messages: [{ id: 'mock' }] };
};
llm.answerFromKnowledgeBase = async () => 'NOT_RELEVANT';
llm.classifyTone = async () => ({ abusive: false });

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

function whatsappTextPayload(phoneNumberId, from, body) {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        changes: [
          {
            value: {
              metadata: { phone_number_id: phoneNumberId },
              messages: [{ from, type: 'text', text: { body } }],
            },
          },
        ],
      },
    ],
  };
}

function whatsappButtonReplyPayload(phoneNumberId, from, buttonId, buttonTitle) {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        changes: [
          {
            value: {
              metadata: { phone_number_id: phoneNumberId },
              messages: [
                {
                  from,
                  type: 'interactive',
                  interactive: { type: 'button_reply', button_reply: { id: buttonId, title: buttonTitle } },
                },
              ],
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

// Fire-and-forget: webhook.js acks 200 before processing finishes, so give
// the async handler a tick to run before asserting on its effects.
function settle() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('GET verify handshake still works unmodified', async () => {
  const res = await fetch(
    `${baseUrl}/api/webhook/whatsapp?hub.mode=subscribe&hub.verify_token=test-verify-token&hub.challenge=abc123`
  );
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'abc123');
});

test('main menu is sent as an interactive list (5 options exceeds the 3-button cap), not plain text', async () => {
  const from = '923001111111';
  const status = await post(whatsappTextPayload('pnid-Faisalabad', from, 'hi'));
  assert.equal(status, 200);
  await settle();

  const last = sentCalls[sentCalls.length - 1];
  assert.equal(last.kind, 'list');
  assert.ok(last.body.includes('How may I help you today?'));
  assert.deepEqual(
    last.sections[0].rows.map((r) => r.id),
    ['menu_roles', 'menu_locations', 'menu_timings', 'menu_salary', 'menu_hr']
  );
});

test('tapping a reply button (city_faisalabad) advances the flow exactly like typing "Faisalabad" would', async () => {
  const from = '923002222222';

  await post(whatsappTextPayload('pnid-Faisalabad', from, 'hi'));
  await settle();
  await post(whatsappTextPayload('pnid-Faisalabad', from, '1')); // apply
  await settle();
  await post(whatsappTextPayload('pnid-Faisalabad', from, 'Ayesha')); // name
  await settle();
  await post(whatsappTextPayload('pnid-Faisalabad', from, 'ayesha@example.com')); // email
  await settle();

  // Bot should now be asking for the city as 3 reply buttons.
  const cityPrompt = sentCalls[sentCalls.length - 1];
  assert.equal(cityPrompt.kind, 'buttons');
  assert.deepEqual(
    cityPrompt.buttons.map((b) => b.id),
    ['city_faisalabad', 'city_lahore', 'city_islamabad']
  );

  // Candidate TAPS "Islamabad" instead of typing it.
  const status = await post(whatsappButtonReplyPayload('pnid-Faisalabad', from, 'city_islamabad', 'Islamabad'));
  assert.equal(status, 200);
  await settle();

  const contactId = `+${from}`;
  const row = db.prepare('SELECT stage, data FROM conversations WHERE contact_id = ?').get(contactId);
  const data = JSON.parse(row.data);
  assert.equal(data.livingCity, 'Islamabad');
  assert.equal(row.stage, 'APPLY_CV');

  const lastLoggedIn = db
    .prepare("SELECT message FROM message_logs WHERE phone = ? AND direction = 'in' ORDER BY id DESC LIMIT 1")
    .get(contactId);
  assert.equal(lastLoggedIn.message, 'Islamabad');
});

test('Meta redelivering the exact same message (same id) only produces one reply, not a duplicate', async () => {
  const from = '923004444444';
  const payload = whatsappTextPayload('pnid-Faisalabad', from, 'hi');
  // Give the message an explicit id, like a real Meta payload always has -
  // this is what the dedup guard keys on.
  payload.entry[0].changes[0].value.messages[0].id = 'wamid.DUPLICATETEST1';

  const before = sentCalls.length;
  await post(payload);
  await settle();
  const afterFirst = sentCalls.length;
  assert.equal(afterFirst, before + 1, 'first delivery should produce exactly one reply');

  // Meta redelivers the identical webhook (same message id) - this must be
  // silently dropped, not processed again into a second outbound send.
  await post(payload);
  await settle();
  assert.equal(sentCalls.length, afterFirst, 'redelivery of the same message id must not send a second reply');
});

test('an unmapped/stale button id falls back to its visible title instead of crashing', async () => {
  const from = '923003333333';
  await post(whatsappTextPayload('pnid-Faisalabad', from, 'hi'));
  await settle();

  const status = await post(
    whatsappButtonReplyPayload('pnid-Faisalabad', from, 'some_old_button_id', 'General Information')
  );
  assert.equal(status, 200);
  await settle();
  // Falling back to the title text ("General Information") isn't a menu
  // option the bot recognizes, so it should reply with the polite fallback
  // instead of crashing the handler.
  const last = sentCalls[sentCalls.length - 1];
  assert.ok(last.body.includes("couldn't quite understand") || last.body.includes('How may I help you today?'));
});

test('a disabled office (bot_enabled = 0) is silently ignored - no reply is sent, and it never crashes the webhook', async () => {
  db.prepare("UPDATE offices SET bot_enabled = 0 WHERE city = 'Lahore'").run();
  try {
    const from = '923005551212';
    const before = sentCalls.length;
    const status = await post(whatsappTextPayload('pnid-Lahore', from, 'hi'));
    assert.equal(status, 200);
    await settle();
    assert.equal(sentCalls.length, before, 'a message to a disabled office must produce no outbound reply at all');
  } finally {
    db.prepare("UPDATE offices SET bot_enabled = 1 WHERE city = 'Lahore'").run();
  }
});

test('disabling one office does not affect another - Faisalabad still replies while Lahore is disabled', async () => {
  db.prepare("UPDATE offices SET bot_enabled = 0 WHERE city = 'Lahore'").run();
  try {
    const from = '923005551313';
    const status = await post(whatsappTextPayload('pnid-Faisalabad', from, 'hi'));
    assert.equal(status, 200);
    await settle();
    assert.match(sentCalls[sentCalls.length - 1].body, /How may I help you today?/);
  } finally {
    db.prepare("UPDATE offices SET bot_enabled = 1 WHERE city = 'Lahore'").run();
  }
});
