// Unit coverage for the PERSISTED webhook dedup guard (see
// services/webhookDedup.js) - protects against Meta's at-least-once webhook
// delivery causing the bot to send a duplicate reply for the same inbound
// message/comment, and specifically against that guard resetting across a
// backend restart (a real bug found live: an in-memory-only version let a
// redelivered comment webhook slip through as "new" after a restart,
// producing a genuine duplicate public comment reply).

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-webhookdedup-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;

const webhookDedup = require('../src/services/webhookDedup');

test.after(() => {
  try {
    fs.unlinkSync(tmpDbPath);
    fs.unlinkSync(`${tmpDbPath}-wal`);
    fs.unlinkSync(`${tmpDbPath}-shm`);
  } catch {
    /* best effort cleanup */
  }
});

test('a message id is only reported as "already processed" the second time it is seen', () => {
  assert.equal(webhookDedup.alreadyProcessed('wamid.UNIQUE1'), false);
  assert.equal(webhookDedup.alreadyProcessed('wamid.UNIQUE1'), true);
  assert.equal(webhookDedup.alreadyProcessed('wamid.UNIQUE1'), true);
});

test('different ids are tracked independently', () => {
  assert.equal(webhookDedup.alreadyProcessed('wamid.A'), false);
  assert.equal(webhookDedup.alreadyProcessed('wamid.B'), false);
  assert.equal(webhookDedup.alreadyProcessed('wamid.A'), true);
  assert.equal(webhookDedup.alreadyProcessed('wamid.B'), true);
});

test('a missing/undefined id is never deduped (safe default for hand-built payloads with no id)', () => {
  assert.equal(webhookDedup.alreadyProcessed(undefined), false);
  assert.equal(webhookDedup.alreadyProcessed(undefined), false);
  assert.equal(webhookDedup.alreadyProcessed(null), false);
  assert.equal(webhookDedup.alreadyProcessed(''), false);
});

test('an id already marked processed is STILL recognized after the module is reloaded (simulates a backend restart) - the actual bug found live', () => {
  assert.equal(webhookDedup.alreadyProcessed('comment:18171387268434660'), false);

  // Force a fresh require of the module, matching what happens when the
  // whole backend process restarts - a plain in-memory Set would lose this
  // entirely; the persisted version must not.
  delete require.cache[require.resolve('../src/services/webhookDedup')];
  const reloaded = require('../src/services/webhookDedup');

  assert.equal(reloaded.alreadyProcessed('comment:18171387268434660'), true);
});
