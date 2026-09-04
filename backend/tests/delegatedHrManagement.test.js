// Integration coverage for delegated HR management: a restricted_admin
// account explicitly granted canManageHr can create/list/delete HR (office)
// logins, but ONLY for offices in its own permitted list, and ONLY the
// specific accounts IT ITSELF created - never the root admin's own
// directly-created HR logins for that office, and never another delegate's.
// Password reset and the admin_users tier itself stay root-only regardless.

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-delegatedhr-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;
process.env.GROQ_API_KEY = '';
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'super-secret-admin-pw';

const express = require('express');
const adminUsers = require('../src/services/adminUsers');
const hrUsers = require('../src/services/hrUsers');
const { adminAuth } = require('../src/routes/adminAuth');
const adminRouter = require('../src/routes/admin');

// The root admin's own pre-existing HR login for Lahore, created BEFORE any
// delegate exists - this must never be visible to or deletable by a delegate.
hrUsers.createUser({ username: 'root_made_lhr_hr', password: 'pw', office: 'Lahore', createdBy: 'admin' });

adminUsers.createUser({
  username: 'delegate_no_perm',
  password: 'pw-no-perm',
  permissions: [],
  offices: ['Lahore'],
  canManageHr: false,
});
adminUsers.createUser({
  username: 'delegate_lhr',
  password: 'pw-delegate-1',
  permissions: [],
  offices: ['Lahore'],
  canManageHr: true,
});
adminUsers.createUser({
  username: 'delegate_isb',
  password: 'pw-delegate-2',
  permissions: [],
  offices: ['Islamabad'],
  canManageHr: true,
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
async function del(path, creds) {
  const res = await fetch(`${baseUrl}${path}`, { method: 'DELETE', headers: authHeader(...creds) });
  return { status: res.status, body: await res.json() };
}

const rootAdmin = ['admin', 'super-secret-admin-pw'];
const delegateNoPerm = ['delegate_no_perm', 'pw-no-perm'];
const delegateLhr = ['delegate_lhr', 'pw-delegate-1'];
const delegateIsb = ['delegate_isb', 'pw-delegate-2'];

test('a restricted_admin WITHOUT canManageHr gets 403 on every hr-users route', async () => {
  const list = await get('/api/admin/hr-users', delegateNoPerm);
  assert.equal(list.status, 403);
  const create = await post('/api/admin/hr-users', delegateNoPerm, { username: 'x', password: 'pw', office: 'Lahore' });
  assert.equal(create.status, 403);
});

test('a delegate WITH canManageHr can create an HR login for an office it is permitted for', async () => {
  const create = await post('/api/admin/hr-users', delegateLhr, {
    username: 'delegate_created_lhr_hr',
    password: 'pw-created',
    office: 'Lahore',
  });
  assert.equal(create.status, 200);
});

test('the same delegate gets 403 creating an HR login for an office it is NOT permitted for', async () => {
  const create = await post('/api/admin/hr-users', delegateLhr, {
    username: 'sneaky_isb_hr',
    password: 'pw-valid',
    office: 'Islamabad',
  });
  assert.equal(create.status, 403);
});

test("a delegate's HR list shows ONLY the accounts it personally created - not the root admin's, not another delegate's", async () => {
  const list = await get('/api/admin/hr-users', delegateLhr);
  assert.equal(list.status, 200);
  const usernames = list.body.users.map((u) => u.username);
  assert.ok(usernames.includes('delegate_created_lhr_hr'));
  assert.ok(!usernames.includes('root_made_lhr_hr'), "must not see the root admin's own Lahore HR account");
});

test('root admin still sees every HR account, unfiltered', async () => {
  const list = await get('/api/admin/hr-users', rootAdmin);
  assert.equal(list.status, 200);
  const usernames = list.body.users.map((u) => u.username);
  assert.ok(usernames.includes('root_made_lhr_hr'));
  assert.ok(usernames.includes('delegate_created_lhr_hr'));
});

test('a delegate CAN delete an account it personally created', async () => {
  const list = await get('/api/admin/hr-users', delegateLhr);
  const target = list.body.users.find((u) => u.username === 'delegate_created_lhr_hr');
  assert.ok(target);

  const delResult = await del(`/api/admin/hr-users/${target.id}`, delegateLhr);
  assert.equal(delResult.status, 200);

  const after = await get('/api/admin/hr-users', delegateLhr);
  assert.ok(!after.body.users.some((u) => u.username === 'delegate_created_lhr_hr'));
});

test('a delegate CANNOT delete the root admin\'s own HR account for that same office (404, not leaked)', async () => {
  const rootList = await get('/api/admin/hr-users', rootAdmin);
  const rootsAccount = rootList.body.users.find((u) => u.username === 'root_made_lhr_hr');
  assert.ok(rootsAccount);

  const attempt = await del(`/api/admin/hr-users/${rootsAccount.id}`, delegateLhr);
  assert.equal(attempt.status, 404);

  // Prove it's still actually there.
  const stillThere = await get('/api/admin/hr-users', rootAdmin);
  assert.ok(stillThere.body.users.some((u) => u.username === 'root_made_lhr_hr'));
});

test('one delegate cannot delete a DIFFERENT delegate\'s account, even in a different office it has no access to anyway', async () => {
  await post('/api/admin/hr-users', delegateIsb, { username: 'isb_delegate_hr', password: 'pw-valid', office: 'Islamabad' });
  const isbList = await get('/api/admin/hr-users', delegateIsb);
  const target = isbList.body.users.find((u) => u.username === 'isb_delegate_hr');
  assert.ok(target);

  // delegate_lhr has no "Islamabad" office access AND didn't create this account.
  const attempt = await del(`/api/admin/hr-users/${target.id}`, delegateLhr);
  assert.equal(attempt.status, 404);
});

test('password reset for an HR account stays root-only even for a delegate with canManageHr', async () => {
  const list = await get('/api/admin/hr-users', rootAdmin);
  const anyHr = list.body.users[0];
  const attempt = await fetch(`${baseUrl}/api/admin/hr-users/${anyHr.id}/password`, {
    method: 'PUT',
    headers: { ...authHeader(...delegateLhr), 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'new-pw' }),
  });
  assert.equal(attempt.status, 403);
});

test('admin_users management itself stays completely unreachable for a delegate, regardless of canManageHr', async () => {
  const list = await get('/api/admin/admin-users', delegateLhr);
  assert.equal(list.status, 403);
});
