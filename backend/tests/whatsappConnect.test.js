// Connecting a WhatsApp number (services/whatsappConnect.js): every step really
// talks to Meta, nothing is saved unless it works, and wrong details are
// explained. Meta is simulated here with the answers its API really gives.
const path = require('path');
const os = require('os');
const fs = require('fs');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-connect-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;
delete process.env.META_APP_SECRET;

const express = require('express');
const { db } = require('../src/db');
const whatsapp = require('../src/services/whatsapp');
const { connectNumber } = require('../src/services/whatsappConnect');

process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'connect-test-pw';

const SITE = 'https://bot.example.com';
const PHONE = '111111111111111';
const WABA = '222222222222222';
const realFetch = global.fetch;
let meta;
let calls;

const fail = (status, code, message) => ({ status, body: { error: { code, message } } });

function resetMeta(overrides = {}) {
  calls = [];
  meta = {
    token: { is_valid: true, app_id: '999', expires_at: 0, scopes: ['whatsapp_business_messaging', 'whatsapp_business_management'] },
    phone: {
      id: PHONE, display_phone_number: '+92 300 0000000', verified_name: 'Aims Test', status: 'CONNECTED', platform_type: 'CLOUD_API',
      is_on_biz_app: false, webhook_configuration: { application: `${SITE}/api/webhook/whatsapp` },
    },
    wabaPhones: [{ id: PHONE }],
    register: null,
    ...overrides,
  };
}

global.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (!u.startsWith('https://graph.facebook.com/')) return realFetch(url, opts);
  const p = u.replace(/^https:\/\/graph\.facebook\.com\/v[\d.]+\//, '');
  const method = opts.method || 'GET';
  calls.push({ method, path: p.split('?')[0], body: opts.body ? JSON.parse(opts.body) : null, auth: opts.headers?.Authorization });
  let r;
  if (p.startsWith('debug_token')) r = meta.token.code ? fail(401, 190, 'Invalid OAuth access token') : { status: 200, body: { data: meta.token } };
  else if (p.startsWith(`${PHONE}/register`)) {
    r = meta.register || { status: 200, body: { success: true } };
    if (r.status === 200) meta.phone = { ...meta.phone, status: 'CONNECTED', platform_type: 'CLOUD_API' };
  } else if (p.startsWith(`${PHONE}?`)) r = { status: 200, body: meta.phone };
  else if (p.startsWith(`${WABA}/phone_numbers`)) r = { status: 200, body: { data: meta.wabaPhones } };
  else if (p.startsWith(`${WABA}/subscribed_apps`)) r = { status: 200, body: { success: true } };
  else if (p.startsWith(`${WABA}?`)) r = { status: 200, body: { id: WABA, status: 'ACTIVE' } };
  else r = fail(400, 100, 'Unsupported get request.');
  return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'Content-Type': 'application/json' } });
};

const details = (o = {}) => ({ city: 'Lahore', phoneNumberId: PHONE, accessToken: 'good-token', wabaId: WABA, siteUrl: SITE, ...o });
const lahore = () => db.prepare("SELECT * FROM offices WHERE city = 'Lahore'").get();

test.beforeEach(() => {
  resetMeta();
  db.prepare('DELETE FROM office_secondary_numbers').run();
  db.prepare("UPDATE offices SET phone_number_id = 'old-' || city, access_token = 'old-token', waba_id = 'old-waba', verified = 1, bot_enabled = 1").run();
});
test.after(() => {
  global.fetch = realFetch;
  for (const s of ['', '-wal', '-shm']) try { fs.unlinkSync(tmpDbPath + s); } catch { /* best effort */ }
});

test('a registered number is checked, subscribed to its account, then saved', async () => {
  const r = await connectNumber(details({ phoneNumberId: ` ${PHONE}\n`, accessToken: 'Bearer good-token ' }));
  assert.equal(r.ok, true);
  assert.ok(r.steps.every((s) => s.status === 'ok'), JSON.stringify(r.steps));
  assert.ok(calls.some((c) => c.method === 'POST' && c.path === `${WABA}/subscribed_apps`), 'the app must be subscribed');
  assert.ok(!calls.some((c) => c.path.endsWith('/register')), 'an already registered number is not registered again');
  const o = lahore();
  assert.deepEqual([o.phone_number_id, o.access_token, o.waba_id, o.verified], [PHONE, 'good-token', WABA, 1]);
});

test('a NEW number asks for a PIN, then gets registered with it', async () => {
  resetMeta();
  meta.phone = { ...meta.phone, status: 'PENDING', platform_type: 'NOT_APPLICABLE' };
  const first = await connectNumber(details());
  assert.equal(first.ok, false);
  assert.equal(first.needsPin, true);
  assert.equal(lahore().phone_number_id, 'old-Lahore', 'the working number must stay in place');

  const second = await connectNumber(details({ pin: '123456' }));
  assert.equal(second.ok, true);
  assert.deepEqual(calls.find((c) => c.path === `${PHONE}/register`).body, { messaging_product: 'whatsapp', pin: '123456' });
  assert.equal(lahore().phone_number_id, PHONE);
});

test('a number shared with the WhatsApp Business phone app is never re-registered', async () => {
  meta.phone = { ...meta.phone, is_on_biz_app: true, status: 'PENDING' };
  assert.equal((await connectNumber(details())).ok, true);
  assert.ok(!calls.some((c) => c.path.endsWith('/register')));
});

test('every failure explains itself and leaves the current number untouched', async () => {
  const cases = [
    [{ wabaId: '' }, {}, /WhatsApp Business Account ID is needed/],
    [{ phoneNumberId: '+923000000000' }, {}, /not the phone number itself/],
    [{}, { token: { code: 190 } }, /doesn't accept this access token/],
    [{}, { token: { is_valid: false, error: { message: 'Session has expired' } } }, /Session has expired/],
    [{}, { token: { is_valid: true, scopes: ['whatsapp_business_messaging'] } }, /whatsapp_business_management/],
    [{ phoneNumberId: '333333333333333' }, {}, /can't find this Phone Number ID/],
    [{}, { wabaPhones: [{ id: '5' }] }, /not in that WhatsApp Business Account/],
    [{ pin: '000000' }, { register: fail(400, 133005, 'PIN mismatch'), notRegistered: true }, /PIN is wrong/],
  ];
  for (const [input, state, expected] of cases) {
    resetMeta(state);
    if (state.notRegistered) meta.phone = { ...meta.phone, status: 'PENDING', platform_type: 'NOT_APPLICABLE' };
    const r = await connectNumber(details(input));
    assert.equal(r.ok, false);
    assert.match(r.error, expected);
    assert.deepEqual([lahore().phone_number_id, lahore().access_token, lahore().verified], ['old-Lahore', 'old-token', 1]);
  }
});

test('the account ID pasted as the Phone Number ID is caught (Meta answers 200 for it)', async () => {
  const r = await connectNumber(details({ phoneNumberId: WABA, wabaId: PHONE }));
  assert.equal(r.ok, false);
  assert.match(r.error, /different ID in it/);
  db.prepare("UPDATE offices SET phone_number_id = ? WHERE city = 'Lahore'").run(WABA);
  const t = await whatsapp.verifyOfficeConnection('Lahore');
  assert.equal(t.ok, false, 'Test Connection must not show Verified for it either');
});

test('a number already used by another office is refused', async () => {
  db.prepare("UPDATE offices SET phone_number_id = ? WHERE city = 'Islamabad'").run(PHONE);
  assert.match((await connectNumber(details())).error, /main number of Islamabad/);
  assert.match((await connectNumber(details({ city: 'Islamabad', target: 'secondary' }))).error, /main number of Islamabad/);
  db.prepare("UPDATE offices SET phone_number_id = 'x' WHERE city = 'Islamabad'").run();
  whatsapp.addSecondaryNumber('Faisalabad', { phoneNumberId: PHONE, accessToken: 't' });
  assert.match((await connectNumber(details())).error, /extra number of Faisalabad/);
});

test('temporary token and wrong webhook address are saved with a clear warning', async () => {
  meta.token.expires_at = Math.round(Date.now() / 1000) + 20 * 3600;
  meta.phone.webhook_configuration = { application: 'https://old.ngrok-free.dev/api/webhook/whatsapp' };
  const r = await connectNumber(details());
  assert.equal(r.ok, true);
  const warns = r.steps.filter((s) => s.status === 'warn').map((s) => s.detail).join('\n');
  assert.match(warns, /temporary and stops in about 20 hours/);
  assert.match(warns, /old\.ngrok-free\.dev/);
});

test('HTTP: extra number connects and routes to its office; saving unchanged details keeps Verified', async () => {
  const { adminAuth } = require('../src/routes/adminAuth');
  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminAuth, require('../src/routes/admin'));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const call = (method, p, body) =>
    realFetch(`http://127.0.0.1:${server.address().port}/api/admin${p}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Basic ${Buffer.from('admin:connect-test-pw').toString('base64')}` },
      body: JSON.stringify(body),
    });
  try {
    const res = await call('POST', '/offices/Faisalabad/connect-number', { target: 'secondary', phoneNumberId: PHONE, accessToken: 'good-token', wabaId: WABA, siteUrl: SITE });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.ok, true);
    assert.ok(!JSON.stringify(body).includes('good-token'), 'the token must never be sent back');
    assert.equal(whatsapp.getOfficeByPhoneNumberId(PHONE).city, 'Faisalabad');

    await call('PUT', '/offices/Lahore', { phoneNumberId: 'old-Lahore' });
    assert.equal(lahore().verified, 1);
    await call('PUT', '/offices/Lahore', { phoneNumberId: ' changed ' });
    assert.deepEqual([lahore().phone_number_id, lahore().verified], ['changed', 0]);
  } finally {
    server.close();
  }
});
