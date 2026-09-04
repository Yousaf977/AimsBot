// Unit coverage for the custom, granular-permission admin login tier (see
// services/adminUsers.js) - the middle ground between the single root admin
// (unrestricted) and hr_users (locked to one office, HR-facing tabs only).

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-adminusers-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;
process.env.GROQ_API_KEY = '';

const adminUsers = require('../src/services/adminUsers');
const hrUsers = require('../src/services/hrUsers');

test.after(() => {
  try {
    fs.unlinkSync(tmpDbPath);
    fs.unlinkSync(`${tmpDbPath}-wal`);
    fs.unlinkSync(`${tmpDbPath}-shm`);
  } catch {
    /* best effort cleanup */
  }
});

test('createUser + verifyCredentials round-trips permissions/offices/canReply exactly', () => {
  adminUsers.createUser({
    username: 'regional_lhr_isb',
    password: 'pw-123',
    permissions: ['conversations', 'leads'],
    offices: ['Lahore', 'Islamabad'],
    canReply: false,
  });

  const verified = adminUsers.verifyCredentials('regional_lhr_isb', 'pw-123');
  assert.ok(verified);
  assert.deepEqual(verified.permissions, ['conversations', 'leads']);
  assert.deepEqual(verified.offices, ['Lahore', 'Islamabad']);
  assert.equal(verified.canReply, false);

  assert.equal(adminUsers.verifyCredentials('regional_lhr_isb', 'wrong-pw'), null);
  assert.equal(adminUsers.verifyCredentials('nonexistent', 'pw-123'), null);
});

test('canReply defaults to true when not explicitly set to false', () => {
  adminUsers.createUser({ username: 'default_reply', password: 'pw', permissions: ['leads'], offices: ['Faisalabad'] });
  const verified = adminUsers.verifyCredentials('default_reply', 'pw');
  assert.equal(verified.canReply, true);
});

test('listUsers returns every account with parsed fields, deleteUser removes it', () => {
  adminUsers.createUser({ username: 'temp_account', password: 'pw', permissions: ['company'], offices: [] });
  const before = adminUsers.listUsers();
  const found = before.find((u) => u.username === 'temp_account');
  assert.ok(found);
  assert.deepEqual(found.permissions, ['company']);

  adminUsers.deleteUser(found.id);
  const after = adminUsers.listUsers();
  assert.ok(!after.some((u) => u.username === 'temp_account'));
});

test('updatePermissions changes permissions/offices/canReply for an existing account', () => {
  adminUsers.createUser({ username: 'updatable', password: 'pw', permissions: ['leads'], offices: ['Faisalabad'], canReply: true });
  const [{ id }] = adminUsers.listUsers().filter((u) => u.username === 'updatable');

  adminUsers.updatePermissions(id, { permissions: ['conversations'], offices: ['Lahore', 'Islamabad'], canReply: false });
  const updated = adminUsers.listUsers().find((u) => u.id === id);
  assert.deepEqual(updated.permissions, ['conversations']);
  assert.deepEqual(updated.offices, ['Lahore', 'Islamabad']);
  assert.equal(updated.canReply, false);
});

test('resetPassword changes the password without touching permissions', () => {
  adminUsers.createUser({ username: 'resettable', password: 'old-pw', permissions: ['learning'], offices: [] });
  const [{ id }] = adminUsers.listUsers().filter((u) => u.username === 'resettable');

  adminUsers.resetPassword(id, 'new-pw');
  assert.equal(adminUsers.verifyCredentials('resettable', 'old-pw'), null);
  const verified = adminUsers.verifyCredentials('resettable', 'new-pw');
  assert.ok(verified);
  assert.deepEqual(verified.permissions, ['learning']);
});

test('a username already taken by an HR account cannot be reused for an admin account, and vice versa', () => {
  hrUsers.createUser({ username: 'shared_name', password: 'pw', office: 'Faisalabad' });

  assert.throws(
    () => adminUsers.createUser({ username: 'shared_name', password: 'pw2', permissions: [], offices: [] }),
    /already taken/
  );

  adminUsers.createUser({ username: 'admin_first', password: 'pw', permissions: [], offices: [] });
  assert.throws(() => hrUsers.createUser({ username: 'admin_first', password: 'pw2', office: 'Lahore' }), /already taken/);
});
