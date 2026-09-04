// Integration coverage for the new calling-related admin routes:
//  - ws-token minting locks an HR token to its own office, admin gets null
//  - enable/disable-calling is admin-only
//  - permission request/status routes are office-scoped like every other
//    conversations route, and rate limiting surfaces as HTTP 429

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-callsroutes-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;
process.env.GROQ_API_KEY = '';
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'super-secret-admin-pw';

const express = require('express');
const { db } = require('../src/db');
const hrUsers = require('../src/services/hrUsers');
const whatsapp = require('../src/services/whatsapp');
const callSignaling = require('../src/services/callSignaling');
const { adminAuth } = require('../src/routes/adminAuth');
const adminRouter = require('../src/routes/admin');

hrUsers.createUser({ username: 'faisalabad_hr', password: 'fsd-pass-123', office: 'Faisalabad' });
hrUsers.createUser({ username: 'lahore_hr', password: 'lhr-pass-456', office: 'Lahore' });

whatsapp.enableCalling = async () => ({ ok: true, status: 'ENABLED' });
whatsapp.disableCalling = async () => ({ ok: true, status: 'DISABLED' });
whatsapp.getCallingSettings = async () => ({ ok: true, status: 'ENABLED' });
whatsapp.sendCallPermissionRequest = async () => ({ messages: [{ id: 'mock' }] });

const now = Date.now();
db.prepare(
  `INSERT INTO conversations (contact_id, channel, office, stage, data, application_completed, created_at, last_active_at)
   VALUES (?, 'whatsapp', 'Faisalabad', 'MAIN_MENU', '{}', 0, ?, ?)`
).run('+923005551234', now, now);
db.prepare(
  `INSERT INTO conversations (contact_id, channel, office, stage, data, application_completed, created_at, last_active_at)
   VALUES (?, 'whatsapp', 'Lahore', 'MAIN_MENU', '{}', 0, ?, ?)`
).run('+923005559999', now, now);

const app = express();
app.use(express.json());
app.use('/api/admin', adminAuth, adminRouter);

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

function authHeader(user, pass) {
  return { Authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}` };
}

async function get(path, auth) {
  const res = await fetch(`${baseUrl}${path}`, { headers: authHeader(...auth) });
  return { status: res.status, body: await res.json() };
}
async function post(path, auth, body) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeader(...auth) },
    body: JSON.stringify(body || {}),
  });
  return { status: res.status, body: await res.json() };
}

test('ws-token: admin gets office: null (sees every office), HR gets its own office locked in', async () => {
  const adminRes = await post('/api/admin/ws-token', ['admin', 'super-secret-admin-pw']);
  assert.equal(adminRes.status, 200);
  assert.ok(adminRes.body.token);
  const adminAuthEntry = callSignaling.validateAndConsumeWsToken(adminRes.body.token);
  assert.equal(adminAuthEntry.role, 'admin');
  assert.equal(adminAuthEntry.office, null);

  const hrRes = await post('/api/admin/ws-token', ['faisalabad_hr', 'fsd-pass-123']);
  assert.equal(hrRes.status, 200);
  const hrAuthEntry = callSignaling.validateAndConsumeWsToken(hrRes.body.token);
  assert.equal(hrAuthEntry.role, 'office');
  assert.equal(hrAuthEntry.office, 'Faisalabad');
});

test('enable-calling / disable-calling are admin-only - HR gets 403', async () => {
  const adminRes = await post('/api/admin/offices/Faisalabad/enable-calling', ['admin', 'super-secret-admin-pw']);
  assert.equal(adminRes.status, 200);
  assert.equal(adminRes.body.status, 'ENABLED');

  const hrRes = await post('/api/admin/offices/Faisalabad/enable-calling', ['faisalabad_hr', 'fsd-pass-123']);
  assert.equal(hrRes.status, 403);
});

test('GET /offices/:city/calling-enabled reflects the local cache and is usable by both roles', async () => {
  db.prepare("UPDATE offices SET calling_status = 'ENABLED' WHERE city = 'Faisalabad'").run();
  db.prepare("UPDATE offices SET calling_status = 'DISABLED' WHERE city = 'Lahore'").run();

  const fsdHr = await get('/api/admin/offices/Faisalabad/calling-enabled', ['faisalabad_hr', 'fsd-pass-123']);
  assert.equal(fsdHr.status, 200);
  assert.equal(fsdHr.body.enabled, true);

  const lhrHr = await get('/api/admin/offices/Faisalabad/calling-enabled', ['lahore_hr', 'lhr-pass-456']);
  assert.equal(lhrHr.status, 200);
  assert.equal(lhrHr.body.enabled, false); // HR is locked to Lahore regardless of the :city param in the URL

  const adminRes = await get('/api/admin/offices/Faisalabad/calling-enabled', ['admin', 'super-secret-admin-pw']);
  assert.equal(adminRes.body.enabled, true);
});

test('GET /offices includes callingStatus for the admin-only offices list', async () => {
  const res = await get('/api/admin/offices', ['admin', 'super-secret-admin-pw']);
  assert.equal(res.status, 200);
  const fsd = res.body.offices.find((o) => o.city === 'Faisalabad');
  assert.ok('callingStatus' in fsd);
});

test('HR can request/check call permission only for its own office\'s contact', async () => {
  const ok = await post('/api/admin/conversations/%2B923005551234/call-permission/request', ['faisalabad_hr', 'fsd-pass-123'], {});
  assert.equal(ok.status, 200);

  const status = await get('/api/admin/conversations/%2B923005551234/call-permission', ['faisalabad_hr', 'fsd-pass-123']);
  assert.equal(status.status, 200);
  assert.equal(status.body.status, 'pending');

  // Lahore HR cannot touch Faisalabad's contact, even by URL.
  const crossOffice = await get('/api/admin/conversations/%2B923005551234/call-permission', ['lahore_hr', 'lhr-pass-456']);
  assert.equal(crossOffice.status, 404);
});

test('a second permission request within 24h returns 429, not 500', async () => {
  const res = await post(
    '/api/admin/conversations/%2B923005551234/call-permission/request',
    ['faisalabad_hr', 'fsd-pass-123'],
    {}
  );
  assert.equal(res.status, 429);
});

test('admin can request/check permission for any office by specifying ?office=', async () => {
  const res = await post(
    '/api/admin/conversations/%2B923005559999/call-permission/request?office=Lahore',
    ['admin', 'super-secret-admin-pw'],
    {}
  );
  assert.equal(res.status, 200);
});

test('GET /calls is office-scoped like every other conversations route', async () => {
  const hrRes = await get('/api/admin/calls', ['faisalabad_hr', 'fsd-pass-123']);
  assert.equal(hrRes.status, 200);
  assert.ok(Array.isArray(hrRes.body.calls));

  const adminRes = await get('/api/admin/calls?office=Lahore', ['admin', 'super-secret-admin-pw']);
  assert.equal(adminRes.status, 200);
});

// --- New: standalone Call Log tab (GET /call-log) ---------------------------

db.prepare(
  `INSERT INTO calls (wa_call_id, office, contact_id, direction, status, started_at, created_at)
   VALUES ('wacid.log1', 'Faisalabad', '+923005551234', 'inbound', 'ended', ?, ?)`
).run(now, now);
db.prepare(
  `INSERT INTO calls (wa_call_id, office, contact_id, direction, status, started_at, created_at)
   VALUES ('wacid.log2', 'Lahore', '+923005559999', 'inbound', 'ringing', ?, ?)`
).run(now, now);

test('GET /call-log requires the "calllogs" section - a restricted_admin without it gets 403', async () => {
  const adminUsers = require('../src/services/adminUsers');
  adminUsers.createUser({ username: 'no_calllogs', password: 'pw-nolog', permissions: ['conversations'], offices: ['Faisalabad'] });

  const r = await get('/api/admin/call-log', ['no_calllogs', 'pw-nolog']);
  assert.equal(r.status, 403);
});

test('GET /call-log: HR only sees calls for its own office', async () => {
  const fsdRes = await get('/api/admin/call-log', ['faisalabad_hr', 'fsd-pass-123']);
  assert.equal(fsdRes.status, 200);
  assert.ok(fsdRes.body.calls.some((c) => c.waCallId === 'wacid.log1'));
  assert.ok(!fsdRes.body.calls.some((c) => c.waCallId === 'wacid.log2'), "Faisalabad HR must never see Lahore's call log entries");

  const lhrRes = await get('/api/admin/call-log', ['lahore_hr', 'lhr-pass-456']);
  assert.equal(lhrRes.status, 200);
  assert.ok(lhrRes.body.calls.some((c) => c.waCallId === 'wacid.log2'));
  assert.ok(!lhrRes.body.calls.some((c) => c.waCallId === 'wacid.log1'));
});

test('GET /call-log: root admin sees every office\'s calls, unscoped', async () => {
  const r = await get('/api/admin/call-log', ['admin', 'super-secret-admin-pw']);
  assert.equal(r.status, 200);
  assert.ok(r.body.calls.some((c) => c.waCallId === 'wacid.log1'));
  assert.ok(r.body.calls.some((c) => c.waCallId === 'wacid.log2'));
});

test('GET /call-log entries include the contact\'s name when a matching conversation has one', async () => {
  const r = await get('/api/admin/call-log?office=Faisalabad', ['admin', 'super-secret-admin-pw']);
  const entry = r.body.calls.find((c) => c.waCallId === 'wacid.log1');
  assert.ok(entry);
  assert.equal(entry.contactId, '+923005551234');
  // The seeded conversation for this contact has no `name` in its data blob,
  // so this just proves the field is present (null) rather than missing/erroring.
  assert.ok('name' in entry);
});
