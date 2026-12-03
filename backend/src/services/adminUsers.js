const { db } = require('../db');
const { hashPassword, timingSafeEqualHex } = require('./hrUsers');
const credentialCache = require('./credentialCache');

// Custom, granular-permission admin logins - see routes/adminAuth.js for how
// these are authenticated and routes/admin.js for how `permissions`/`offices`
// gate individual routes. Reuses hrUsers.js's scrypt hashing (same security
// properties, no reason to duplicate it for a second table).

function createUser({ username, password, permissions, offices, canReply, canManageHr, shareHistory }) {
  const trimmed = username.trim();
  // Usernames are shared across both login tables in practice (one login
  // box, checked against root admin -> hr_users -> admin_users in order) -
  // a collision with an HR username would be confusing even though SQLite
  // itself only enforces uniqueness within this one table.
  const clash = db.prepare('SELECT 1 FROM hr_users WHERE username = ?').get(trimmed);
  if (clash) throw new Error('That username is already taken by an HR account.');

  const now = Date.now();
  // shareHistory defaults to true (matches how every account has always
  // behaved) - only an EXPLICIT false restricts this account to data created
  // from this exact moment onward (see routes/admin.js's history_cutoff use).
  const historyCutoff = shareHistory === false ? now : null;

  const { hash, salt } = hashPassword(password);
  db.prepare(
    `INSERT INTO admin_users (username, password_hash, salt, permissions, offices, can_reply, can_manage_hr, history_cutoff, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    trimmed,
    hash,
    salt,
    JSON.stringify(permissions || []),
    JSON.stringify(offices || []),
    canReply === false ? 0 : 1,
    canManageHr ? 1 : 0,
    historyCutoff,
    now
  );
}

function rowToUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    permissions: JSON.parse(row.permissions || '[]'),
    offices: JSON.parse(row.offices || '[]'),
    canReply: !!row.can_reply,
    canManageHr: !!row.can_manage_hr,
    historyCutoff: row.history_cutoff,
    createdAt: row.created_at,
  };
}

function verifyCredentials(username, password) {
  // See services/credentialCache.js - avoids a sync scrypt on every poll.
  const cached = credentialCache.get('admin_users', username, password);
  if (cached) return structuredClone(cached);
  const row = db.prepare('SELECT * FROM admin_users WHERE username = ?').get(username);
  if (!row) return null;
  const { hash } = hashPassword(password, row.salt);
  if (!timingSafeEqualHex(hash, row.password_hash)) return null;
  const user = rowToUser(row);
  credentialCache.set('admin_users', username, password, user);
  return structuredClone(user);
}

// Drops any cached login for this row before it is changed or deleted.
function invalidateCachedLogin(id) {
  const row = db.prepare('SELECT username FROM admin_users WHERE id = ?').get(id);
  credentialCache.invalidateUser('admin_users', row ? row.username : null);
}

function listUsers() {
  return db.prepare('SELECT * FROM admin_users ORDER BY username').all().map(rowToUser);
}

function updatePermissions(id, { permissions, offices, canReply, canManageHr, shareHistory }) {
  // Re-stamped to "now" every time shareHistory is (re-)set to false, so
  // toggling restriction back on later always means "from this edit forward,"
  // not some stale timestamp from a previous save.
  const historyCutoff = shareHistory === false ? Date.now() : null;
  invalidateCachedLogin(id);
  db.prepare(
    'UPDATE admin_users SET permissions = ?, offices = ?, can_reply = ?, can_manage_hr = ?, history_cutoff = ? WHERE id = ?'
  ).run(
    JSON.stringify(permissions || []),
    JSON.stringify(offices || []),
    canReply === false ? 0 : 1,
    canManageHr ? 1 : 0,
    historyCutoff,
    id
  );
}

function resetPassword(id, password) {
  invalidateCachedLogin(id);
  const { hash, salt } = hashPassword(password);
  db.prepare('UPDATE admin_users SET password_hash = ?, salt = ? WHERE id = ?').run(hash, salt, id);
}

function deleteUser(id) {
  invalidateCachedLogin(id);
  db.prepare('DELETE FROM admin_users WHERE id = ?').run(id);
}

module.exports = { createUser, verifyCredentials, listUsers, updatePermissions, resetPassword, deleteUser };
