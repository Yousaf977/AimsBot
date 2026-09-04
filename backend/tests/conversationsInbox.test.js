// Covers the live Conversations inbox / human-takeover feature:
//  - WhatsApp only - Instagram/Messenger never show up here, even if asked for
//  - each office has its own separate password, and one office's password
//    can never see or touch another office's chats
//  - while human_takeover is on for a contact, the bot must stay completely
//    silent (no reply, no state-machine progression) - a human is expected
//    to reply manually from the dashboard instead

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-inbox-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;
process.env.GROQ_API_KEY = '';

const { db } = require('../src/db');
const whatsapp = require('../src/services/whatsapp');
const metaMessaging = require('../src/services/metaMessaging');
const googleSheets = require('../src/services/googleSheets');
const googleDrive = require('../src/services/googleDrive');
const llm = require('../src/services/llm');
const conversationsAdmin = require('../src/services/conversationsAdmin');
const { handleIncomingMessage } = require('../src/conversation/flowEngine');

const whatsappOutbox = [];
whatsapp.sendText = async (office, to, body) => {
  whatsappOutbox.push({ office, to, body });
  return { messages: [{ id: 'mock' }] };
};
whatsapp.sendInteractiveButtons = async (office, to, { body }) => {
  whatsappOutbox.push({ office, to, body });
  return { messages: [{ id: 'mock' }] };
};
whatsapp.sendInteractiveList = async (office, to, { body }) => {
  whatsappOutbox.push({ office, to, body });
  return { messages: [{ id: 'mock' }] };
};
const metaOutbox = [];
metaMessaging.sendText = async (channel, to, body) => {
  metaOutbox.push({ channel, to, body });
  return { message_id: 'mock' };
};
googleSheets.upsertLeadRow = async () => ({ rowNumber: 1, updated: false });
googleDrive.uploadCv = async () => ({ fileId: 'mock', link: 'https://drive.google.com/mock' });
llm.answerFromKnowledgeBase = async () => 'NOT_RELEVANT';
llm.classifyTone = async () => ({ abusive: false });

for (const city of ['Faisalabad', 'Lahore', 'Islamabad']) {
  db.prepare('UPDATE offices SET phone_number_id = ?, access_token = ?, chat_password = ? WHERE city = ?').run(
    `pnid-${city}`,
    `token-${city}`,
    `${city}-secret`,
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


test('bot replies normally by default (human_takeover off)', async () => {
  const from = '923001112222';
  await handleIncomingMessage({ channel: 'whatsapp', officeCity: 'Faisalabad', from, text: 'hi' });
  const last = whatsappOutbox[whatsappOutbox.length - 1];
  assert.ok(last.body.includes('How may I help you today?'));
});

test('turning human takeover on silences the bot completely for that contact', async () => {
  const from = '923003334444';
  const contactId = '+923003334444';

  await handleIncomingMessage({ channel: 'whatsapp', officeCity: 'Faisalabad', from, text: 'hi' });
  const countBefore = whatsappOutbox.length;

  conversationsAdmin.setHumanTakeover(contactId, 'Faisalabad', true);

  const result = await handleIncomingMessage({ channel: 'whatsapp', officeCity: 'Faisalabad', from, text: '1' });
  assert.equal(result.reply, null);
  assert.equal(whatsappOutbox.length, countBefore); // no new bot reply was sent

  const row = db.prepare('SELECT stage FROM conversations WHERE contact_id = ?').get(contactId);
  assert.equal(row.stage, 'MAIN_MENU'); // state machine did not advance either
});

test('the inbound message is still logged during human takeover, so it shows up live', async () => {
  const contactId = '+923003334444';
  const thread = conversationsAdmin.getThread(contactId, 'Faisalabad');
  assert.ok(thread.some((m) => m.direction === 'in' && m.message === '1'));
});

test('human agent reply goes out through the same WhatsApp sender and gets logged as "out"', async () => {
  const contactId = '+923003334444';
  await conversationsAdmin.sendHumanReply(contactId, 'Faisalabad', 'Hi, this is Sarah from HR - how can I help?');

  const last = whatsappOutbox[whatsappOutbox.length - 1];
  assert.equal(last.to, contactId);
  assert.ok(last.body.includes('Sarah from HR'));

  const thread = conversationsAdmin.getThread(contactId, 'Faisalabad');
  const lastLog = thread[thread.length - 1];
  assert.equal(lastLog.direction, 'out');
  assert.equal(lastLog.message, 'Hi, this is Sarah from HR - how can I help?');
});

test('turning human takeover back off lets the bot resume answering normally', async () => {
  const from = '923003334444';
  const contactId = '+923003334444';

  conversationsAdmin.setHumanTakeover(contactId, 'Faisalabad', false);

  const beforeCount = whatsappOutbox.length;
  await handleIncomingMessage({ channel: 'whatsapp', officeCity: 'Faisalabad', from, text: 'menu' });
  assert.ok(whatsappOutbox.length > beforeCount);
  const last = whatsappOutbox[whatsappOutbox.length - 1];
  assert.ok(last.body.includes('How may I help you today?'));
});

test('listConversations only returns that office\'s contacts, never another office\'s', async () => {
  await handleIncomingMessage({ channel: 'whatsapp', officeCity: 'Lahore', from: '923009998888', text: 'hi' });

  const faisalabadList = conversationsAdmin.listConversations('Faisalabad');
  const lahoreList = conversationsAdmin.listConversations('Lahore');

  assert.ok(faisalabadList.some((c) => c.contactId === '+923003334444'));
  assert.ok(!faisalabadList.some((c) => c.contactId === '+923009998888'));
  assert.ok(lahoreList.some((c) => c.contactId === '+923009998888'));
  assert.ok(!lahoreList.some((c) => c.contactId === '+923003334444'));
});

// Powers the Conversations tab's Scheduled/Unscheduled filter - a
// conversation row is "scheduled" exactly when its matching leads row
// (same phone + living_city, since WhatsApp's contact_id IS the phone
// number) has an interview_date on file.
test('listConversations exposes scheduled/interviewDate, derived from a matching leads row for that same office', async () => {
  const now = Date.now();
  db.prepare(
    `INSERT INTO leads (phone, channel, name, living_city, interview_date, created_at, updated_at)
     VALUES ('+923003334444', 'whatsapp', 'Scheduled Guy', 'Faisalabad', ?, ?, ?)`
  ).run(now + 86400000, now, now);

  const list = conversationsAdmin.listConversations('Faisalabad');
  const scheduledRow = list.find((c) => c.contactId === '+923003334444');
  assert.ok(scheduledRow.scheduled, 'a contact with a matching leads.interview_date must read as scheduled');
  assert.equal(scheduledRow.interviewDate, now + 86400000);

  const unscheduledRow = list.find((c) => c.contactId !== '+923003334444');
  assert.ok(unscheduledRow, 'sanity check: another Faisalabad contact exists to compare against');
  assert.equal(unscheduledRow.scheduled, false, 'a contact with no matching leads row (or no interview_date) must read as unscheduled');
});

test('a wrong/other office cannot read, toggle, or reply to a contact that belongs to a different office', () => {
  const faisalabadContact = '+923003334444';
  assert.throws(() => conversationsAdmin.getThread(faisalabadContact, 'Lahore'));
  assert.throws(() => conversationsAdmin.setHumanTakeover(faisalabadContact, 'Lahore', true));
});

test('an ordinary (non-escalated) Instagram/Messenger conversation never shows up anywhere - its office stays NULL until HR is requested', async () => {
  await handleIncomingMessage({ channel: 'messenger', from: 'psid12345', text: 'hi' });
  const contactId = 'messenger:psid12345';

  const list = conversationsAdmin.listConversations('Faisalabad');
  assert.ok(!list.some((c) => c.contactId === contactId));

  assert.throws(() => conversationsAdmin.getThread(contactId, 'Faisalabad'));
  assert.throws(() => conversationsAdmin.setHumanTakeover(contactId, 'Faisalabad', true));
});

// An escalated Instagram/Messenger chat lives ONLY in the separate Social
// Media Chats tab (see services/conversationsAdmin.js listSocialConversations/
// tests/socialChats.test.js) - it must NEVER also appear in this WhatsApp
// Conversations tab, even once it's been assigned a real office. The two
// tabs were found to overlap during testing (a real bug) - this guards
// against that regression.
test('an Instagram/Messenger chat that DID ask for HR and picked a city NEVER shows up in the WhatsApp Conversations tab, even for its own assigned office', async () => {
  const from = 'psid_escalated_1';
  const contactId = 'messenger:psid_escalated_1';

  await handleIncomingMessage({ channel: 'messenger', from, text: 'hi' });
  await handleIncomingMessage({ channel: 'messenger', from, text: '3' }); // interact with HR -> asks for city
  await handleIncomingMessage({ channel: 'messenger', from, text: 'Faisalabad' }); // picks a city -> escalates

  assert.ok(
    !conversationsAdmin.listConversations('Faisalabad').some((c) => c.contactId === contactId),
    'must not appear in the WhatsApp Conversations tab, even for the office it was assigned to'
  );
  assert.throws(
    () => conversationsAdmin.assertContactBelongsToOffice(contactId, 'Faisalabad'),
    'the Conversations-tab guard must reject an Instagram/Messenger contact id outright'
  );
  await assert.rejects(() => conversationsAdmin.sendHumanReply(contactId, 'Faisalabad', 'Hi!'));
});
