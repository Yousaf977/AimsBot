// Integration coverage for the custom "Admin" login tier's real-world
// enforcement (routes/adminAuth.js requireSection/requireAdminSection/
// requireReplyAllowed + routes/admin.js) - a granted section is accessible,
// an ungranted one is a hard 403 (not a silent empty result), office access
// is scoped to exactly the permitted list even when the URL asks for
// something else, view-only (canReply: false) can see but not send, and the
// Assign Roles routes themselves stay root-admin-only no matter what
// permissions an account has been given.

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-restrictedadmin-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;
process.env.GROQ_API_KEY = '';
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'super-secret-admin-pw';

const express = require('express');
const { db } = require('../src/db');
const adminUsers = require('../src/services/adminUsers');
const whatsapp = require('../src/services/whatsapp');
const { adminAuth } = require('../src/routes/adminAuth');
const adminRouter = require('../src/routes/admin');

whatsapp.sendText = async () => ({ messages: [{ id: 'mock' }] });

for (const city of ['Faisalabad', 'Lahore', 'Islamabad']) {
  db.prepare('UPDATE offices SET phone_number_id = ?, access_token = ? WHERE city = ?').run(`pnid-${city}`, `token-${city}`, city);
}

const now = Date.now();
db.prepare(
  `INSERT INTO leads (phone, channel, name, email, living_city, job_applied_for, source_office, created_at, updated_at)
   VALUES (?, 'whatsapp', ?, ?, ?, 'Business Sales Executive', ?, ?, ?)`
).run('+923000001111', 'Lahore Candidate', 'a@example.com', 'Lahore', 'Lahore', now, now);
db.prepare(
  `INSERT INTO leads (phone, channel, name, email, living_city, job_applied_for, source_office, created_at, updated_at)
   VALUES (?, 'whatsapp', ?, ?, ?, 'Business Sales Executive', ?, ?, ?)`
).run('+923000002222', 'Faisalabad Candidate', 'b@example.com', 'Faisalabad', 'Faisalabad', now, now);

db.prepare(
  `INSERT INTO conversations (contact_id, channel, office, stage, data, application_completed, created_at, last_active_at)
   VALUES (?, 'whatsapp', 'Faisalabad', 'MAIN_MENU', '{}', 0, ?, ?)`
).run('+923005551234', now, now);

adminUsers.createUser({
  username: 'leads_only_lahore',
  password: 'pw-leads',
  permissions: ['leads'],
  offices: ['Lahore'],
});

adminUsers.createUser({
  username: 'convo_viewer',
  password: 'pw-convo',
  permissions: ['conversations'],
  offices: ['Faisalabad'],
  canReply: false,
});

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
async function get(path, creds) {
  const res = await fetch(`${baseUrl}${path}`, { headers: authHeader(...creds) });
  return { status: res.status, body: await res.json() };
}
async function post(path, creds, body) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { ...authHeader(...creds), 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  return { status: res.status, body: await res.json() };
}

const leadsOnly = ['leads_only_lahore', 'pw-leads'];
const convoViewer = ['convo_viewer', 'pw-convo'];
const rootAdmin = ['admin', 'super-secret-admin-pw'];

test('/me reports role=restricted_admin with its permissions/offices/canReply', async () => {
  const r = await get('/api/admin/me', leadsOnly);
  assert.equal(r.status, 200);
  assert.equal(r.body.role, 'restricted_admin');
  assert.deepEqual(r.body.permissions, ['leads']);
  assert.deepEqual(r.body.offices, ['Lahore']);
  assert.equal(r.body.canReply, true);
});

test('a granted section for a permitted office returns 200 with correctly scoped data', async () => {
  const r = await get('/api/admin/leads?city=Lahore', leadsOnly);
  assert.equal(r.status, 200);
  assert.ok(r.body.leads.every((l) => l.living_city === 'Lahore'));
});

test('omitting ?city= merges just the permitted office list, not everything', async () => {
  const r = await get('/api/admin/leads', leadsOnly);
  assert.equal(r.status, 200);
  assert.ok(r.body.leads.every((l) => l.living_city === 'Lahore'));
  assert.ok(!r.body.leads.some((l) => l.name === 'Faisalabad Candidate'));
});

test('asking for an office NOT in the permitted list is a hard 403, not a silent empty result', async () => {
  const r = await get('/api/admin/leads?city=Faisalabad', leadsOnly);
  assert.equal(r.status, 403);
});

test('an ungranted section is a hard 403', async () => {
  for (const path of ['/api/admin/social', '/api/admin/company-info', '/api/admin/webhook-settings', '/api/admin/google', '/api/admin/learning/faqs']) {
    const r = await get(path, leadsOnly);
    assert.equal(r.status, 403, `expected 403 for leads-only account on ${path}, got ${r.status}`);
  }
});

test('Assign Roles routes (hr-users AND admin-users) stay root-admin-only, never grantable regardless of permissions', async () => {
  for (const path of ['/api/admin/hr-users', '/api/admin/admin-users']) {
    const r = await get(path, leadsOnly);
    assert.equal(r.status, 403, `expected 403 for restricted_admin on ${path}, got ${r.status}`);
  }
  const create = await post('/api/admin/admin-users', leadsOnly, { username: 'sneaky', password: 'pw', permissions: ['company'], offices: [] });
  assert.equal(create.status, 403);
});

test('root admin can create/list/delete a restricted admin account via the real routes', async () => {
  const create = await post('/api/admin/admin-users', rootAdmin, {
    username: 'via_http',
    password: 'pw-http',
    permissions: ['company'],
    offices: [],
  });
  assert.equal(create.status, 200);

  const list = await get('/api/admin/admin-users', rootAdmin);
  assert.equal(list.status, 200);
  const found = list.body.users.find((u) => u.username === 'via_http');
  assert.ok(found);
  assert.deepEqual(found.permissions, ['company']);

  // The new account genuinely works and is scoped as configured.
  const loginCheck = await get('/api/admin/me', ['via_http', 'pw-http']);
  assert.equal(loginCheck.status, 200);
  assert.equal(loginCheck.body.role, 'restricted_admin');
});

test('/offices list is filtered to only the permitted offices for a restricted_admin with "meta"', async () => {
  adminUsers.createUser({ username: 'meta_fsd_only', password: 'pw', permissions: ['meta'], offices: ['Faisalabad'] });
  const r = await get('/api/admin/offices', ['meta_fsd_only', 'pw']);
  assert.equal(r.status, 200);
  assert.equal(r.body.offices.length, 1);
  assert.equal(r.body.offices[0].city, 'Faisalabad');

  // Reaching for a specific city outside the permitted list is a 403.
  const forbidden = await get('/api/admin/offices/Lahore/calling-status', ['meta_fsd_only', 'pw']);
  assert.equal(forbidden.status, 403);
});

test('every office defaults to botEnabled: true, and root admin can toggle it off/on via /bot-enabled', async () => {
  const before = await get('/api/admin/offices', rootAdmin);
  assert.ok(before.body.offices.every((o) => o.botEnabled === true));

  const off = await post('/api/admin/offices/Faisalabad/bot-enabled', rootAdmin, { enabled: false });
  assert.equal(off.status, 200);
  assert.equal(off.body.botEnabled, false);

  const afterOff = await get('/api/admin/offices', rootAdmin);
  const faisalabad = afterOff.body.offices.find((o) => o.city === 'Faisalabad');
  assert.equal(faisalabad.botEnabled, false);
  // Untouched offices are unaffected.
  assert.equal(afterOff.body.offices.find((o) => o.city === 'Lahore').botEnabled, true);

  const on = await post('/api/admin/offices/Faisalabad/bot-enabled', rootAdmin, { enabled: true });
  assert.equal(on.status, 200);
  assert.equal(on.body.botEnabled, true);
});

test('/bot-enabled is office-scoped exactly like calling-status - a restricted_admin cannot toggle an office outside their permitted list', async () => {
  const forbidden = await post('/api/admin/offices/Lahore/bot-enabled', ['meta_fsd_only', 'pw'], { enabled: false });
  assert.equal(forbidden.status, 403);

  const allowed = await post('/api/admin/offices/Faisalabad/bot-enabled', ['meta_fsd_only', 'pw'], { enabled: false });
  assert.equal(allowed.status, 200);
  // Restore, so it doesn't leak into later tests in this file.
  await post('/api/admin/offices/Faisalabad/bot-enabled', ['meta_fsd_only', 'pw'], { enabled: true });
});

test('view-only (canReply: false): can GET conversations/messages but is blocked from sending', async () => {
  const list = await get('/api/admin/conversations?office=Faisalabad', convoViewer);
  assert.equal(list.status, 200);

  const thread = await get('/api/admin/conversations/%2B923005551234/messages?office=Faisalabad', convoViewer);
  assert.equal(thread.status, 200);

  const reply = await post('/api/admin/conversations/%2B923005551234/reply?office=Faisalabad', convoViewer, { text: 'hi' });
  assert.equal(reply.status, 403);

  const takeover = await post('/api/admin/conversations/%2B923005551234/takeover?office=Faisalabad', convoViewer, { enabled: true });
  assert.equal(takeover.status, 403);
});
