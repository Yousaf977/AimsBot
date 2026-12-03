const crypto = require('crypto');
const { db } = require('../db');
const credentialCache = require('./credentialCache');

// scrypt is built into Node - no extra dependency needed for real password
// hashing (vs. the plaintext ADMIN_USERNAME/ADMIN_PASSWORD env pair, which
// stays as-is per spec's "keep it simple" for that single account). Each
// user gets their own random salt so two identical passwords never produce
// the same stored hash.
function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { hash, salt };
}

function timingSafeEqualHex(a, b) {
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// `permissions`: undefined/null = unrestricted (full access to every HR
// section, the historical default) - an array (even empty) explicitly
// limits this account to exactly those sections. See routes/admin.js
// HR_SECTION_KEYS for the fixed list of sections an HR account could ever
// be granted/denied.
function createUser({ username, password, office, createdBy, shareHistory, permissions }) {
  const trimmed = username.trim();
  // Usernames are shared across both login tables in practice (one login
  // box, checked in order against root admin -> hr_users -> admin_users) -
  // a raw query here (not importing services/adminUsers.js) avoids a
  // circular require, since that module imports hashPassword from here.
  const clash = db.prepare('SELECT 1 FROM admin_users WHERE username = ?').get(trimmed);
  if (clash) throw new Error('That username is already taken by an admin account.');

  const now = Date.now();
  // shareHistory defaults to true (matches how every account has always
  // behaved) - only an EXPLICIT false restricts this account to data created
  // from this exact moment onward (see routes/admin.js's history_cutoff use).
  const historyCutoff = shareHistory === false ? now : null;

  const { hash, salt } = hashPassword(password);
  db.prepare(
    'INSERT INTO hr_users (username, password_hash, salt, office, created_by, history_cutoff, permissions, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(trimmed, hash, salt, office, createdBy || null, historyCutoff, Array.isArray(permissions) ? JSON.stringify(permissions) : null, now);
}

function verifyCredentials(username, password) {
  // Skip the (synchronous, CPU-heavy) scrypt for a recently verified login -
  // see services/credentialCache.js.
  const cached = credentialCache.get('hr_users', username, password);
  if (cached) return structuredClone(cached);
  const row = db.prepare('SELECT * FROM hr_users WHERE username = ?').get(username);
  if (!row) return null;
  const { hash } = hashPassword(password, row.salt);
  if (!timingSafeEqualHex(hash, row.password_hash)) return null;
  const user = {
    username: row.username,
    office: row.office,
    historyCutoff: row.history_cutoff,
    permissions: row.permissions !== null ? JSON.parse(row.permissions) : null,
  };
  credentialCache.set('hr_users', username, password, user);
  return structuredClone(user);
}

// Drops any cached login for this row - called BEFORE every mutation, while
// the row (and so its username) still exists.
function invalidateCachedLogin(id) {
  const row = db.prepare('SELECT username FROM hr_users WHERE id = ?').get(id);
  credentialCache.invalidateUser('hr_users', row ? row.username : null);
}

function listUsers() {
  return db
    .prepare('SELECT id, username, office, created_by, history_cutoff, permissions, created_at FROM hr_users ORDER BY office, username')
    .all()
    .map((row) => ({ ...row, permissions: row.permissions !== null ? JSON.parse(row.permissions) : null }));
}

// Used before a delegated (restricted_admin) delete/manage action to check
// which office this specific account belongs to and who created it - a
// delegate with canManageHr can only ever touch accounts it personally
// created, never the root admin's own directly-created HR logins or another
// delegate's (see routes/admin.js).
function getUserById(id) {
  const row = db.prepare('SELECT id, username, office, created_by, history_cutoff, permissions, created_at FROM hr_users WHERE id = ?').get(id);
  if (!row) return null;
  return { ...row, permissions: row.permissions !== null ? JSON.parse(row.permissions) : null };
}

// Sets (or clears, with null) exactly which sections this HR account can
// access - lets an existing login be given more access or have some removed
// without recreating it. `permissions: null` resets it back to unrestricted
// (full access), matching a brand-new account's default.
function updatePermissions(id, permissions) {
  invalidateCachedLogin(id);
  db.prepare('UPDATE hr_users SET permissions = ? WHERE id = ?').run(
    Array.isArray(permissions) ? JSON.stringify(permissions) : null,
    id
  );
}

function deleteUser(id) {
  invalidateCachedLogin(id);
  db.prepare('DELETE FROM hr_users WHERE id = ?').run(id);
}

function resetPassword(id, password) {
  invalidateCachedLogin(id);
  const { hash, salt } = hashPassword(password);
  db.prepare('UPDATE hr_users SET password_hash = ?, salt = ? WHERE id = ?').run(hash, salt, id);
}

module.exports = {
  createUser,
  verifyCredentials,
  listUsers,
  getUserById,
  updatePermissions,
  deleteUser,
  resetPassword,
  // Shared with services/adminUsers.js - identical scrypt-based hashing, no
  // reason to duplicate it for the new custom-permission admin tier.
  hashPassword,
  timingSafeEqualHex,
};
