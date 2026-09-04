// Integration coverage for the per-office HR login system:
//  - the existing admin account keeps working exactly as before, with full
//    access to everything
//  - an HR (office) account can log in with its own username/password, and
//    only ever sees its own office's leads/conversations/summary
//  - an HR account gets a hard 403 on every admin-only route, even if it
//    somehow knows the URL
//  - an HR account cannot see another office's data even by tampering with
//    the office/city query string - the server always forces its own office

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-hrauth-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;
process.env.GROQ_API_KEY = '';
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'super-secret-admin-pw';

const express = require('express');
const { db } = require('../src/db');
const hrUsers = require('../src/services/hrUsers');
const { adminAuth } = require('../src/routes/adminAuth');
const adminRouter = require('../src/routes/admin');

hrUsers.createUser({ username: 'faisalabad_hr', password: 'fsd-pass-123', office: 'Faisalabad' });
hrUsers.createUser({ username: 'lahore_hr', password: 'lhr-pass-456', office: 'Lahore' });

// Seed a lead for each office so the isolation checks have real rows to try
// (and fail) to cross.
const now = Date.now();
db.prepare(
  `INSERT INTO leads (phone, channel, name, email, living_city, job_applied_for, source_office, created_at, updated_at)
   VALUES (?, 'whatsapp', ?, ?, ?, 'Business Sales Executive', ?, ?, ?)`
).run('+923000000001', 'Fsd Candidate', 'a@example.com', 'Faisalabad', 'Faisalabad', now, now);
db.prepare(
  `INSERT INTO leads (phone, channel, name, email, living_city, job_applied_for, source_office, created_at, updated_at)
   VALUES (?, 'whatsapp', ?, ?, ?, 'Business Sales Executive', ?, ?, ?)`
).run('+923000000002', 'Lhr Candidate', 'b@example.com', 'Lahore', 'Lahore', now, now);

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

async function put(path, creds, body) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'PUT',
    headers: { ...authHeader(...creds), 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  return { status: res.status, body: await res.json() };
}

test('wrong credentials get 401, for both a fake admin and a fake HR login', async () => {
  const r1 = await get('/api/admin/me', ['admin', 'wrong-password']);
  assert.equal(r1.status, 401);
  const r2 = await get('/api/admin/me', ['faisalabad_hr', 'wrong-password']);
  assert.equal(r2.status, 401);
  const r3 = await get('/api/admin/me', ['nonexistent_user', 'anything']);
  assert.equal(r3.status, 401);
});

test('the spreadsheet link is intentionally readable by both admin and HR accounts', async () => {
  const admin = await get('/api/admin/spreadsheet-link', ['admin', 'super-secret-admin-pw']);
  assert.equal(admin.status, 200);
  const hr = await get('/api/admin/spreadsheet-link', ['faisalabad_hr', 'fsd-pass-123']);
  assert.equal(hr.status, 200);
});

test('admin login works exactly as before and /me reports role=admin', async () => {
  const r = await get('/api/admin/me', ['admin', 'super-secret-admin-pw']);
  assert.equal(r.status, 200);
  assert.equal(r.body.role, 'admin');
  assert.equal(r.body.office, null);
});

test('admin retains full access to every admin-only route (no regression)', async () => {
  const admin = ['admin', 'super-secret-admin-pw'];
  for (const path of ['/api/admin/offices', '/api/admin/company-info', '/api/admin/webhook-settings', '/api/admin/hr-users', '/api/admin/social', '/api/admin/google']) {
    const r = await get(path, admin);
    assert.equal(r.status, 200, `expected 200 for admin on ${path}, got ${r.status}`);
  }
});

test('HR login works with its own username/password and /me reports its office', async () => {
  const r = await get('/api/admin/me', ['faisalabad_hr', 'fsd-pass-123']);
  assert.equal(r.status, 200);
  assert.equal(r.body.role, 'office');
  assert.equal(r.body.office, 'Faisalabad');
});

test('HR account gets 403 on every admin-only route', async () => {
  const hr = ['faisalabad_hr', 'fsd-pass-123'];
  for (const path of ['/api/admin/offices', '/api/admin/company-info', '/api/admin/webhook-settings', '/api/admin/hr-users', '/api/admin/social', '/api/admin/google', '/api/admin/learning/faqs']) {
    const r = await get(path, hr);
    assert.equal(r.status, 403, `expected 403 for HR on ${path}, got ${r.status}`);
  }
});

test('HR account only sees its own office\'s leads, even if it asks for another city', async () => {
  const fsdHr = ['faisalabad_hr', 'fsd-pass-123'];

  const own = await get('/api/admin/leads', fsdHr);
  assert.equal(own.status, 200);
  assert.ok(own.body.leads.every((l) => l.living_city === 'Faisalabad'));
  assert.ok(own.body.leads.some((l) => l.name === 'Fsd Candidate'));

  // Tampering with the query string must not leak Lahore's data.
  const tampered = await get('/api/admin/leads?city=Lahore', fsdHr);
  assert.equal(tampered.status, 200);
  assert.ok(tampered.body.leads.every((l) => l.living_city === 'Faisalabad'));
  assert.ok(!tampered.body.leads.some((l) => l.name === 'Lhr Candidate'));
});

test('HR account\'s /my-office always reflects its own office, ignoring a different ?city= in the URL', async () => {
  const fsdHr = ['faisalabad_hr', 'fsd-pass-123'];
  const r = await get('/api/admin/my-office?city=Lahore', fsdHr);
  assert.equal(r.status, 200);
  assert.equal(r.body.city, 'Faisalabad');
});

test('HR account cannot see another office\'s conversations by passing ?office=OtherCity', async () => {
  const fsdHr = ['faisalabad_hr', 'fsd-pass-123'];
  const r = await get('/api/admin/conversations?office=Lahore', fsdHr);
  assert.equal(r.status, 200);
  // Every conversation returned must actually belong to Faisalabad, never Lahore.
  assert.ok(r.body.conversations.every((c) => c.office === 'Faisalabad'));
});

test('admin can view any office\'s conversations by specifying ?office=City', async () => {
  const admin = ['admin', 'super-secret-admin-pw'];
  const r = await get('/api/admin/conversations?office=Lahore', admin);
  assert.equal(r.status, 200);
});

test('two different HR accounts are fully isolated from each other, not just from admin', async () => {
  const lhrHr = ['lahore_hr', 'lhr-pass-456'];
  const r = await get('/api/admin/leads', lhrHr);
  assert.equal(r.status, 200);
  assert.ok(r.body.leads.every((l) => l.living_city === 'Lahore'));
  assert.ok(!r.body.leads.some((l) => l.name === 'Fsd Candidate'));
});

test('creating an HR account requires all fields and a real office, and duplicate usernames are rejected', async () => {
  const admin = ['admin', 'super-secret-admin-pw'];

  const missingField = await post('/api/admin/hr-users', admin, { username: 'x' });
  assert.equal(missingField.status, 400);

  const badOffice = await post('/api/admin/hr-users', admin, { username: 'y', password: 'pw1234', office: 'Nowhereville' });
  assert.equal(badOffice.status, 404);

  const dup = await post('/api/admin/hr-users', admin, { username: 'faisalabad_hr', password: 'pw1234', office: 'Faisalabad' });
  assert.equal(dup.status, 400);
});

test('creating an HR account with a password shorter than the minimum is rejected', async () => {
  const admin = ['admin', 'super-secret-admin-pw'];
  const res = await post('/api/admin/hr-users', admin, { username: 'shortpw', password: 'abc', office: 'Faisalabad' });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /at least 4 characters/);
});

test('only admin can manage HR users - HR accounts get 403 trying to create or list them', async () => {
  const fsdHr = ['faisalabad_hr', 'fsd-pass-123'];
  const list = await get('/api/admin/hr-users', fsdHr);
  assert.equal(list.status, 403);
  const create = await post('/api/admin/hr-users', fsdHr, { username: 'sneaky', password: 'pw', office: 'Faisalabad' });
  assert.equal(create.status, 403);
});

// --- New: Assign Roles "Edit Access" for HR (office) logins ----------------
// An HR account's permissions default to null (unrestricted, matching every
// HR login's historical behavior) until explicitly narrowed via
// PUT /hr-users/:id/permissions - at that point requireSection starts
// enforcing exactly that list for the account, same as a restricted_admin.

test('a brand-new HR account is unrestricted by default - /me reports permissions: null, and every HR-tier route works', async () => {
  const admin = ['admin', 'super-secret-admin-pw'];
  await post('/api/admin/hr-users', admin, { username: 'islamabad_hr', password: 'isb-pass-789', office: 'Islamabad' });

  const me = await get('/api/admin/me', ['islamabad_hr', 'isb-pass-789']);
  assert.equal(me.status, 200);
  assert.equal(me.body.permissions, null);

  const isbHr = ['islamabad_hr', 'isb-pass-789'];
  for (const path of ['/api/admin/conversations', '/api/admin/social-chats', '/api/admin/call-log', '/api/admin/interviews', '/api/admin/leads']) {
    const r = await get(path, isbHr);
    assert.equal(r.status, 200, `expected 200 for unrestricted HR on ${path}, got ${r.status}`);
  }
});

test('narrowing an HR account to ["leads"] via PUT /hr-users/:id/permissions blocks every other HR-tier section, but leads still works', async () => {
  const admin = ['admin', 'super-secret-admin-pw'];
  await post('/api/admin/hr-users', admin, { username: 'narrow_hr', password: 'narrow-pass-1', office: 'Faisalabad' });
  const created = await get('/api/admin/hr-users', admin);
  const target = created.body.users.find((u) => u.username === 'narrow_hr');

  const edit = await put(`/api/admin/hr-users/${target.id}/permissions`, admin, { permissions: ['leads'] });
  assert.equal(edit.status, 200);

  const narrowHr = ['narrow_hr', 'narrow-pass-1'];
  const me = await get('/api/admin/me', narrowHr);
  assert.deepEqual(me.body.permissions, ['leads']);

  const leadsRes = await get('/api/admin/leads', narrowHr);
  assert.equal(leadsRes.status, 200);

  for (const path of ['/api/admin/conversations', '/api/admin/social-chats', '/api/admin/call-log', '/api/admin/interviews']) {
    const r = await get(path, narrowHr);
    assert.equal(r.status, 403, `expected 403 for leads-only HR on ${path}, got ${r.status}`);
  }
});

test('setting permissions back to null resets an HR account to unrestricted/full access again', async () => {
  const admin = ['admin', 'super-secret-admin-pw'];
  await post('/api/admin/hr-users', admin, { username: 'toggle_hr', password: 'toggle-pass-1', office: 'Lahore', permissions: [] });
  const created = await get('/api/admin/hr-users', admin);
  const target = created.body.users.find((u) => u.username === 'toggle_hr');

  const toggleHr = ['toggle_hr', 'toggle-pass-1'];
  const blocked = await get('/api/admin/conversations', toggleHr);
  assert.equal(blocked.status, 403, 'created with permissions: [] must start fully blocked from every HR-tier section');

  const reset = await put(`/api/admin/hr-users/${target.id}/permissions`, admin, { permissions: null });
  assert.equal(reset.status, 200);

  const allowed = await get('/api/admin/conversations', toggleHr);
  assert.equal(allowed.status, 200, 'permissions: null must restore full/unrestricted access');
});

test('a non-HR section (e.g. "company") can never be granted to an HR account, even by sending it directly', async () => {
  const admin = ['admin', 'super-secret-admin-pw'];
  await post('/api/admin/hr-users', admin, { username: 'sneaky_hr', password: 'sneaky-pass-1', office: 'Faisalabad' });
  const created = await get('/api/admin/hr-users', admin);
  const target = created.body.users.find((u) => u.username === 'sneaky_hr');

  await put(`/api/admin/hr-users/${target.id}/permissions`, admin, { permissions: ['company', 'leads'] });

  const r = await get('/api/admin/company-info', ['sneaky_hr', 'sneaky-pass-1']);
  assert.equal(r.status, 403, 'HR-tier permissions must never be able to unlock an admin-only section');
});

test('editing HR permissions is root-admin-only, not delegatable', async () => {
  const admin = ['admin', 'super-secret-admin-pw'];
  await post('/api/admin/hr-users', admin, { username: 'target_for_403_test', password: 'target-pass-1', office: 'Faisalabad' });
  const created = await get('/api/admin/hr-users', admin);
  const target = created.body.users.find((u) => u.username === 'target_for_403_test');

  const fsdHr = ['faisalabad_hr', 'fsd-pass-123'];
  const r = await put(`/api/admin/hr-users/${target.id}/permissions`, fsdHr, { permissions: ['leads'] });
  assert.equal(r.status, 403);
});
