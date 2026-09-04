// Covers the dashboard-side `escalation_pending` flag semantics -
// distinctly from `human_takeover` - now that the candidate-facing
// "Interact with HR" bot menu option has been removed entirely (per
// explicit instruction) along with the Messenger/Instagram HR_CITY_SELECT
// city-picking flow. Nothing in the live bot ever sets escalation_pending=1
// anymore (grep confirms it), but the underlying dashboard mechanism itself
// - a flag that pins a chat above others until HR genuinely replies, as
// opposed to merely opening it - is left in place since it's generic
// "needs a human reply" infrastructure, not exclusively tied to that one
// removed entry point. These tests set it up directly rather than via the
// bot, since the bot can no longer produce it.

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-escalation-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;
process.env.GROQ_API_KEY = '';

const { db } = require('../src/db');
const whatsapp = require('../src/services/whatsapp');
const conversationsAdmin = require('../src/services/conversationsAdmin');
const { handleIncomingMessage } = require('../src/conversation/flowEngine');

whatsapp.sendText = async () => ({ messages: [{ id: 'mock' }] });
whatsapp.sendInteractiveButtons = async () => ({ messages: [{ id: 'mock' }] });
whatsapp.sendInteractiveList = async () => ({ messages: [{ id: 'mock' }] });

for (const city of ['Faisalabad', 'Lahore', 'Islamabad']) {
  db.prepare('UPDATE offices SET phone_number_id = ?, access_token = ? WHERE city = ?').run(
    `pnid-${city}`,
    `token-${city}`,
    city
  );
}

test.after(() => {
  try {
    fs.unlinkSync(tmpDbPath);
    fs.unlinkSync(`${tmpDbPath}-wal`);
    fs.unlinkSync(`${tmpDbPath}-shm`);
  } catch {
    /* best effort cleanup */
  }
});

function insertConversation(contactId, office, { escalationPending = false, humanTakeover = false } = {}) {
  const now = Date.now();
  db.prepare(
    `INSERT INTO conversations (contact_id, channel, office, stage, data, application_completed, created_at, last_active_at, human_takeover, escalation_pending)
     VALUES (?, 'whatsapp', ?, 'MAIN_MENU', '{}', 0, ?, ?, ?, ?)`
  ).run(contactId, office, now, now, humanTakeover ? 1 : 0, escalationPending ? 1 : 0);
}

test('opening the chat alone does NOT clear escalation_pending - only an actual HR reply does', async () => {
  const contactId = '+923001110002';
  insertConversation(contactId, 'Faisalabad', { escalationPending: true, humanTakeover: true });

  conversationsAdmin.getThread(contactId, 'Faisalabad');

  let row = db.prepare('SELECT human_takeover, escalation_pending FROM conversations WHERE contact_id = ?').get(contactId);
  assert.equal(row.human_takeover, 1);
  assert.equal(row.escalation_pending, 1); // merely opening the chat must not clear it

  let list = conversationsAdmin.listConversations('Faisalabad');
  let entry = list.find((c) => c.contactId === contactId);
  assert.equal(entry.escalationPending, true);

  // HR actually replies now - THIS is what should clear it.
  await conversationsAdmin.sendHumanReply(contactId, 'Faisalabad', 'Hi, thanks for waiting - how can I help?');

  row = db.prepare('SELECT human_takeover, escalation_pending FROM conversations WHERE contact_id = ?').get(contactId);
  assert.equal(row.human_takeover, 1);
  assert.equal(row.escalation_pending, 0); // now resolved, since HR genuinely answered

  list = conversationsAdmin.listConversations('Faisalabad');
  entry = list.find((c) => c.contactId === contactId);
  assert.equal(entry.humanTakeover, true);
  assert.equal(entry.escalationPending, false);
});

test('a conversation flagged escalation_pending is pinned above others, even ones with newer messages', async () => {
  const pendingContact = '+923001110777';
  const newerContact = '+923001110888';

  insertConversation(pendingContact, 'Faisalabad', { escalationPending: true, humanTakeover: true });

  // A completely different candidate messages AFTER - normally this would
  // sort first by recency alone, but the pending one must still be pinned above it.
  await handleIncomingMessage({ channel: 'whatsapp', officeCity: 'Faisalabad', from: '923001110888', text: 'hi' });

  const list = conversationsAdmin.listConversations('Faisalabad');
  const pendingIdx = list.findIndex((c) => c.contactId === pendingContact);
  const newerIdx = list.findIndex((c) => c.contactId === newerContact);
  assert.ok(pendingIdx !== -1 && newerIdx !== -1);
  assert.ok(pendingIdx < newerIdx, 'the pending-escalation chat must appear above the more recently active one');

  // Once HR replies, it drops out of the pinned group and sorts normally
  // (by recency) again - it should no longer be forced above the newer chat.
  await conversationsAdmin.sendHumanReply(pendingContact, 'Faisalabad', 'Hello! How can I help?');
  const pendingEntry = conversationsAdmin.listConversations('Faisalabad').find((c) => c.contactId === pendingContact);
  assert.equal(pendingEntry.escalationPending, false);

  // Prove it actually "goes back down to its place": once something newer
  // than the reply comes in, the formerly-pending chat must sink below it -
  // it's no longer artificially pinned to the top.
  await handleIncomingMessage({ channel: 'whatsapp', officeCity: 'Faisalabad', from: '923001110888', text: 'still there?' });
  const listFinal = conversationsAdmin.listConversations('Faisalabad');
  const pendingIdxFinal = listFinal.findIndex((c) => c.contactId === pendingContact);
  const newerIdxFinal = listFinal.findIndex((c) => c.contactId === newerContact);
  assert.ok(newerIdxFinal < pendingIdxFinal, 'after resolution, plain recency ordering applies - the newer message should now sort above it');
});

test('a manual HR-initiated takeover (not candidate-requested) does NOT set escalation_pending', () => {
  const contactId = '+923001110099';
  insertConversation(contactId, 'Faisalabad');

  conversationsAdmin.setHumanTakeover(contactId, 'Faisalabad', true);

  const list = conversationsAdmin.listConversations('Faisalabad');
  const entry = list.find((c) => c.contactId === contactId);
  assert.equal(entry.humanTakeover, true);
  assert.equal(entry.escalationPending, false);
});
