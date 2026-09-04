const { db } = require('../db');

// Meta's webhook delivery is at-least-once, not exactly-once - Messenger and
// Instagram in particular are known to redeliver the same event (network
// retries, delivery races on Meta's side, or - as found live - a retry after
// our tunnel was briefly unreachable). Without a guard here, a redelivered
// event runs through the whole conversation engine again and sends a
// duplicate outbound reply - which reads as a broken/dumb bot, and is far
// more visible when it's a duplicate PUBLIC comment reply than a duplicate
// DM ever was.
//
// Persisted in the real DB, not just an in-memory Set - a Meta retry can
// easily arrive minutes after the first attempt, long enough to span a
// backend restart (which happens often during active development/testing),
// and an in-memory-only guard would silently reset on every restart, letting
// exactly that kind of retry slip through as "new".
const MAX_AGE_MS = 48 * 60 * 60 * 1000; // Meta's own redelivery window is minutes, not days - generous safety margin
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000; // prune at most once an hour, not on every single call
let lastCleanupAt = 0;

function pruneOldIfDue() {
  const now = Date.now();
  if (now - lastCleanupAt < CLEANUP_INTERVAL_MS) return;
  lastCleanupAt = now;
  db.prepare('DELETE FROM processed_webhook_events WHERE processed_at < ?').run(now - MAX_AGE_MS);
}

function alreadyProcessed(eventId) {
  if (!eventId) return false;
  pruneOldIfDue();
  const existing = db.prepare('SELECT 1 FROM processed_webhook_events WHERE event_id = ?').get(eventId);
  if (existing) return true;
  db.prepare('INSERT OR IGNORE INTO processed_webhook_events (event_id, processed_at) VALUES (?, ?)').run(eventId, Date.now());
  return false;
}

module.exports = { alreadyProcessed };
