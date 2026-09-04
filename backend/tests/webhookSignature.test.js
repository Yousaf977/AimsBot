// Verifies the Meta webhook signature check (X-Hub-Signature-256) actually
// protects the public webhook: a forged request with no/invalid signature is
// rejected once META_APP_SECRET is configured, a genuinely-signed request is
// accepted, and (documented, intentional) requests are still processed when
// no secret is configured at all, so an existing deployment doesn't silently
// stop receiving real messages the moment this ships.

const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-webhooksig-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;
process.env.GROQ_API_KEY = '';

const express = require('express');
const { setConfig } = require('../src/db');
const whatsapp = require('../src/services/whatsapp');
const llm = require('../src/services/llm');
const webhookRouter = require('../src/routes/webhook');

whatsapp.sendText = async () => ({ messages: [{ id: 'mock' }] });
whatsapp.sendInteractiveButtons = async () => ({ messages: [{ id: 'mock' }] });
whatsapp.sendInteractiveList = async () => ({ messages: [{ id: 'mock' }] });
llm.answerFromKnowledgeBase = async () => 'NOT_RELEVANT';
llm.classifyTone = async () => ({ abusive: false });
setConfig('verify_token', 'test-verify-token');

const app = express();
app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf; } }));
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
  delete process.env.META_APP_SECRET;
  try {
    fs.unlinkSync(tmpDbPath);
    fs.unlinkSync(`${tmpDbPath}-wal`);
    fs.unlinkSync(`${tmpDbPath}-shm`);
  } catch {
    /* best effort cleanup */
  }
});

const samplePayload = { object: 'whatsapp_business_account', entry: [] };
const rawBody = JSON.stringify(samplePayload);

function sign(secret, body) {
  return `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
}

async function postRaw(headers) {
  const res = await fetch(`${baseUrl}/api/webhook/whatsapp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: rawBody,
  });
  return res.status;
}

test('with no META_APP_SECRET configured, requests are processed regardless of signature (fail-open until configured)', async () => {
  delete process.env.META_APP_SECRET;
  const status = await postRaw({});
  assert.equal(status, 200);
});

test('once META_APP_SECRET is set, a request with no signature header is rejected with 403', async () => {
  process.env.META_APP_SECRET = 'test-app-secret';
  const status = await postRaw({});
  assert.equal(status, 403);
});

test('once META_APP_SECRET is set, a request with a wrong/forged signature is rejected with 403', async () => {
  process.env.META_APP_SECRET = 'test-app-secret';
  const status = await postRaw({ 'x-hub-signature-256': sign('a-completely-different-secret', rawBody) });
  assert.equal(status, 403);
});

test('once META_APP_SECRET is set, a request with the CORRECT signature is accepted with 200', async () => {
  process.env.META_APP_SECRET = 'test-app-secret';
  const status = await postRaw({ 'x-hub-signature-256': sign('test-app-secret', rawBody) });
  assert.equal(status, 200);
});
