// Integration coverage for the Assign Roles "share existing history" toggle
// (services/hrUsers.js/adminUsers.js history_cutoff + routes/admin.js): an
// account created with the box UNCHECKED only ever sees dashboard stats/
// conversations/leads created at or after its own creation time - old data
// (including an old conversation's message thread, even if the candidate
// messages again later) stays fully invisible, exactly like a genuinely
// different office's data would.

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-history-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;
process.env.GROQ_API_KEY = '';
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'super-secret-admin-pw';

const express = require('express');
const { db } = require('../src/db');
const hrUsers = require('../src/services/hrUsers');
const adminUsers = require('../src/services/adminUsers');
const { adminAuth } = require('../src/routes/adminAuth');
const adminRouter = require('../src/routes/admin');

for (const city of ['Faisalabad', 'Lahore']) {
  db.prepare('UPDATE offices SET phone_number_id = ?, access_token = ? WHERE city = ?').run(`pnid-${city}`, `token-${city}`, city);
}

// A lead/conversation that already existed BEFORE any history-restricted
// account is created below.
const oldTime = Date.now() - 1000 * 60 * 60; // 1 hour ago
db.prepare(
  `INSERT INTO leads (phone, channel, name, email, living_city, job_applied_for, source_office, created_at, updated_at)
   VALUES (?, 'whatsapp', ?, ?, ?, 'Business Sales Executive', ?, ?, ?)`
).run('+923000030001', 'Old Candidate', 'old@example.com', 'Faisalabad', 'Faisalabad', oldTime, oldTime);
db.prepare(
  `INSERT INTO conversations (contact_id, channel, office, stage, data, application_completed, created_at, last_active_at)
   VALUES (?, 'whatsapp', 'Faisalabad', 'MAIN_MENU', '{}', 0, ?, ?)`
).run('+923000030001', oldTime, Date.now());
db.prepare(
  `INSERT INTO message_logs (ts, office, phone, direction, message) VALUES (?, 'Faisalabad', '+923000030001', 'in', 'old message')`
).run(oldTime);

// History-restricted HR account, created NOW (after the data above).
hrUsers.createUser({ username: 'restricted_fsd_hr', password: 'pw-restricted', office: 'Faisalabad', shareHistory: false });
// A normal, unrestricted HR account for comparison.
hrUsers.createUser({ username: 'unrestricted_fsd_hr', password: 'pw-unrestricted', office: 'Faisalabad', shareHistory: true });
// A history-restricted custom Admin (delegate) account, created at the same
// point - must ALSO see only what comes after this moment.
adminUsers.createUser({
  username: 'restricted_delegate',
  password: 'pw-delegate',
  permissions: ['leads', 'conversations'],
  offices: ['Faisalabad'],
  shareHistory: false,
});

// A NEW lead/conversation created AFTER all the accounts above.
const newTime = Date.now();
db.prepare(
  `INSERT INTO leads (phone, channel, name, email, living_city, job_applied_for, source_office, created_at, updated_at)
   VALUES (?, 'whatsapp', ?, ?, ?, 'Business Sales Executive', ?, ?, ?)`
).run('+923000030002', 'New Candidate', 'new@example.com', 'Faisalabad', 'Faisalabad', newTime, newTime);
db.prepare(
  `INSERT INTO conversations (contact_id, channel, office, stage, data, application_completed, created_at, last_active_at)
   VALUES (?, 'whatsapp', 'Faisalabad', 'MAIN_MENU', '{}', 0, ?, ?)`
).run('+923000030002', newTime, newTime);
db.prepare(
  `INSERT INTO message_logs (ts, office, phone, direction, message) VALUES (?, 'Faisalabad', '+923000030002', 'in', 'new message')`
).run(newTime);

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

const restrictedHr = ['restricted_fsd_hr', 'pw-restricted'];
const unrestrictedHr = ['unrestricted_fsd_hr', 'pw-unrestricted'];
const restrictedDelegate = ['restricted_delegate', 'pw-delegate'];
const rootAdmin = ['admin', 'super-secret-admin-pw'];

test('a history-restricted HR account sees the NEW lead but not the OLD one', async () => {
  const res = await get('/api/admin/leads', restrictedHr);
  assert.equal(res.status, 200);
  const names = res.body.leads.map((l) => l.name);
  assert.ok(names.includes('New Candidate'));
  assert.ok(!names.includes('Old Candidate'));
});

test('an unrestricted HR account sees BOTH the old and new lead (default/no regression)', async () => {
  const res = await get('/api/admin/leads', unrestrictedHr);
  assert.equal(res.status, 200);
  const names = res.body.leads.map((l) => l.name);
  assert.ok(names.includes('New Candidate'));
  assert.ok(names.includes('Old Candidate'));
});

test('root admin always sees everything regardless of any cutoff', async () => {
  const res = await get('/api/admin/leads?city=Faisalabad', rootAdmin);
  const names = res.body.leads.map((l) => l.name);
  assert.ok(names.includes('New Candidate'));
  assert.ok(names.includes('Old Candidate'));
});

test('the same restriction applies to the Conversations list', async () => {
  const res = await get('/api/admin/conversations?office=Faisalabad', restrictedHr);
  assert.equal(res.status, 200);
  const contactIds = res.body.conversations.map((c) => c.contactId);
  assert.ok(contactIds.includes('+923000030002'));
  assert.ok(!contactIds.includes('+923000030001'));
});

test('opening the OLD conversation\'s thread directly (even by guessing the contact id) is blocked, not just hidden from the list', async () => {
  const res = await get('/api/admin/conversations/%2B923000030001/messages?office=Faisalabad', restrictedHr);
  assert.equal(res.status, 404);
});

test('opening the NEW conversation\'s thread works fine', async () => {
  const res = await get('/api/admin/conversations/%2B923000030002/messages?office=Faisalabad', restrictedHr);
  assert.equal(res.status, 200);
});

test('a history-restricted custom Admin (delegate) account is equally restricted', async () => {
  const leads = await get('/api/admin/leads', restrictedDelegate);
  const names = leads.body.leads.map((l) => l.name);
  assert.ok(names.includes('New Candidate'));
  assert.ok(!names.includes('Old Candidate'));

  const convos = await get('/api/admin/conversations?office=Faisalabad', restrictedDelegate);
  const contactIds = convos.body.conversations.map((c) => c.contactId);
  assert.ok(!contactIds.includes('+923000030001'));
});
