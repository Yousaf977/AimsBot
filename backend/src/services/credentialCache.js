const crypto = require('crypto');

// Every /api/admin request re-sends Basic Auth (there are no sessions), and
// verifying an hr_users/admin_users password is a synchronous scrypt call
// (tens of ms of main-thread CPU). With the dashboard polling every 1.5-3s per
// HR user, that alone can saturate the event loop. This remembers a
// successful verification for a short TTL, keyed by sha256(table:user:pass) -
// the plaintext password is never stored. Any change to an account
// (password, permissions, offices, deletion) must call invalidateUser() so a
// stale entry can never outlive the change.
const TTL_MS = 5 * 60 * 1000;
const MAX_ENTRIES = 2000;
const entries = new Map(); // key -> { username, user, expiresAt }

function keyFor(table, username, password) {
  return crypto.createHash('sha256').update(`${table}\u0000${username}:${password}`).digest('hex');
}

function get(table, username, password) {
  const key = keyFor(table, username, password);
  const entry = entries.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    entries.delete(key);
    return null;
  }
  return entry.user;
}

function set(table, username, password, user) {
  if (entries.size >= MAX_ENTRIES) entries.delete(entries.keys().next().value);
  entries.set(keyFor(table, username, password), { table, username, user, expiresAt: Date.now() + TTL_MS });
}

// `username` undefined/null clears every entry for that table (used when
// the caller only knows a row id that no longer resolves).
function invalidateUser(table, username) {
  for (const [key, entry] of entries) {
    if (entry.table === table && (username == null || entry.username === username)) entries.delete(key);
  }
}

function clear() {
  entries.clear();
}

module.exports = { get, set, invalidateUser, clear, TTL_MS };
