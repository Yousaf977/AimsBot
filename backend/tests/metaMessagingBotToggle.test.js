// Verifies the Messenger/Instagram "bot on/off" toggle (routes/admin.js PUT
// /social messengerBotEnabled/instagramBotEnabled, checked in routes/
// webhook.js handleMetaMessagingPayload) end-to-end through the real Express
// webhook route: disabling one channel silences it completely while leaving
// the other channel (and comment auto-replies) untouched.

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-metabottoggle-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;
process.env.GROQ_API_KEY = '';

const express = require('express');
const { setConfig } = require('../src/db');
const metaMessaging = require('../src/services/metaMessaging');
const llm = require('../src/services/llm');
const webhookRouter = require('../src/routes/webhook');

const metaOutbox = [];
metaMessaging.sendText = async (channel, to, body) => {
  metaOutbox.push({ channel, to, body });
  return { message_id: 'mock' };
};
metaMessaging.getProfile = async () => ({ username: null, name: null });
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
  try {
    fs.unlinkSync(tmpDbPath);
    fs.unlinkSync(`${tmpDbPath}-wal`);
    fs.unlinkSync(`${tmpDbPath}-shm`);
  } catch {
    /* best effort cleanup */
  }
});

function dmPayload(object, senderId, text) {
  return {
    object,
    entry: [
      {
        id: 'page123',
        messaging: [{ sender: { id: senderId }, recipient: { id: 'page123' }, message: { mid: `mid_${senderId}_${Date.now()}`, text } }],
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

test('with no toggle set, both Messenger and Instagram DMs default to enabled and get a reply', async () => {
  const beforeMessenger = metaOutbox.length;
  await post(dmPayload('page', 'psid_default_on', 'hi'));
  await settle();
  assert.equal(metaOutbox.length, beforeMessenger + 1);
  assert.equal(metaOutbox[metaOutbox.length - 1].channel, 'messenger');

  const beforeInstagram = metaOutbox.length;
  await post(dmPayload('instagram', 'igsid_default_on', 'hi'));
  await settle();
  assert.equal(metaOutbox.length, beforeInstagram + 1);
  assert.equal(metaOutbox[metaOutbox.length - 1].channel, 'instagram');
});

test('disabling messenger_bot_enabled silences Messenger DMs completely, without affecting Instagram', async () => {
  setConfig('messenger_bot_enabled', false);
  try {
    const before = metaOutbox.length;
    const status = await post(dmPayload('page', 'psid_disabled_1', 'hi'));
    assert.equal(status, 200);
    await settle();
    assert.equal(metaOutbox.length, before, 'a disabled Messenger bot must produce no reply at all');

    // Instagram is untouched by Messenger's toggle.
    const beforeIg = metaOutbox.length;
    await post(dmPayload('instagram', 'igsid_still_on_1', 'hi'));
    await settle();
    assert.equal(metaOutbox.length, beforeIg + 1);
  } finally {
    setConfig('messenger_bot_enabled', true);
  }
});

test('disabling instagram_bot_enabled silences Instagram DMs completely, without affecting Messenger', async () => {
  setConfig('instagram_bot_enabled', false);
  try {
    const before = metaOutbox.length;
    const status = await post(dmPayload('instagram', 'igsid_disabled_1', 'hi'));
    assert.equal(status, 200);
    await settle();
    assert.equal(metaOutbox.length, before, 'a disabled Instagram bot must produce no reply at all');

    const beforeMessenger = metaOutbox.length;
    await post(dmPayload('page', 'psid_still_on_1', 'hi'));
    await settle();
    assert.equal(metaOutbox.length, beforeMessenger + 1);
  } finally {
    setConfig('instagram_bot_enabled', true);
  }
});

test('re-enabling after a disable resumes replies normally', async () => {
  setConfig('messenger_bot_enabled', false);
  await post(dmPayload('page', 'psid_resume_1', 'hi'));
  await settle();

  setConfig('messenger_bot_enabled', true);
  const before = metaOutbox.length;
  await post(dmPayload('page', 'psid_resume_1', 'still there?'));
  await settle();
  assert.equal(metaOutbox.length, before + 1);
});
