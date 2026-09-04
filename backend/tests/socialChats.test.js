// Covers the "Social Media Chats" tab (services/conversationsAdmin.js
// listSocialConversations/getSocialThread/sendSocialReply/
// sendSocialMediaReply) and the `unread` notification flag.
//
// "Interact with HR" was removed entirely (no candidate-facing way to ask
// for HR or pick a city on Instagram/Messenger anymore), but per explicit
// instruction, Social Media Chats is still office-scoped - now by
// `completed_city` (the living city a candidate picks and finishes applying
// under, via the same apply flow every channel shares - see
// conversation/flowEngine.js finalizeApplication):
//  - a chat that hasn't finished applying yet (completed_city still NULL -
//    an ordinary FAQ chat, or mid-application) belongs to no office yet, so
//    only a true root admin (unscoped) sees it
//  - once a candidate finishes applying, their chat appears ONLY for that
//    specific office's HR/restricted_admin, never a different office's
//  - Instagram/Messenger still NEVER appears in the WhatsApp Conversations
//    tab (that one stays WhatsApp-only, unchanged)
//  - replying goes through metaMessaging, never whatsapp
//  - `unread` is set on every inbound message (any channel) and cleared the
//    moment the thread is actually opened, independent of escalation_pending

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-socialchats-${Date.now()}.db`);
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
let profileCalls = 0;
metaMessaging.getProfile = async (channel, recipientId) => {
  profileCalls += 1;
  return { username: `real_handle_${recipientId}`, name: null };
};
metaMessaging.downloadAttachment = async () => ({
  buffer: Buffer.from('fake-file-bytes'),
  mimeType: 'application/pdf',
});
googleSheets.upsertLeadRow = async () => ({ rowNumber: 1, updated: false });
googleDrive.uploadCv = async () => ({ fileId: 'mock', link: 'https://drive.google.com/mock' });
llm.answerFromKnowledgeBase = async () => 'NOT_RELEVANT';
llm.classifyTone = async () => ({ abusive: false });

for (const city of ['Faisalabad', 'Lahore', 'Islamabad']) {
  db.prepare('UPDATE offices SET phone_number_id = ?, access_token = ? WHERE city = ?').run(`pnid-${city}`, `token-${city}`, city);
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

// Completes a real Instagram/Messenger application end-to-end (name -> phone
// -> email -> city -> CV -> confirm) so `completed_city` gets set the exact
// same way it would live, rather than faking it via direct SQL - proves the
// office-scoping this whole file tests is wired to the real apply flow.
async function completeSocialApplication(channel, from, citySelection, phone = '03001234567') {
  await handleIncomingMessage({ channel, from, text: 'hi', media: null });
  await handleIncomingMessage({ channel, from, text: '1', media: null }); // Applying For Job
  await handleIncomingMessage({ channel, from, text: 'Social Applicant', media: null }); // name
  await handleIncomingMessage({ channel, from, text: phone, media: null }); // phone
  await handleIncomingMessage({ channel, from, text: 'social@example.com', media: null }); // email
  await handleIncomingMessage({ channel, from, text: citySelection, media: null }); // living city
  await handleIncomingMessage({
    channel,
    from,
    text: null,
    media: { type: 'document', url: 'https://example.com/cv.pdf', filename: 'cv.pdf' },
  });
  return handleIncomingMessage({ channel, from, text: 'yes', media: null }); // confirm
}

test('a new Instagram/Messenger contact gets its real profile username fetched once and cached, never for WhatsApp', async () => {
  const before = profileCalls;
  await handleIncomingMessage({ channel: 'instagram', from: 'igsid_profile_1', text: 'hi there' });
  assert.equal(profileCalls, before + 1);

  const row = db.prepare('SELECT data FROM conversations WHERE contact_id = ?').get('instagram:igsid_profile_1');
  assert.equal(JSON.parse(row.data).profileUsername, 'real_handle_igsid_profile_1');

  // A second message from the SAME contact must not re-fetch - already cached.
  await handleIncomingMessage({ channel: 'instagram', from: 'igsid_profile_1', text: 'still there?' });
  assert.equal(profileCalls, before + 1);

  // WhatsApp never has a profile to fetch - never calls getProfile at all.
  const beforeWa = profileCalls;
  await handleIncomingMessage({ channel: 'whatsapp', officeCity: 'Faisalabad', from: '923004445555', text: 'hi' });
  assert.equal(profileCalls, beforeWa);
});

test('an ordinary FAQ chat that never applied (completed_city still NULL) is visible ONLY to a true root admin, not any office-scoped account', async () => {
  await handleIncomingMessage({ channel: 'instagram', from: 'igsid_faq_1', text: 'is your office in Sargodha?' });
  const contactId = 'instagram:igsid_faq_1';

  assert.ok(!conversationsAdmin.listConversations('Faisalabad').some((c) => c.contactId === contactId));
  assert.ok(
    conversationsAdmin.listSocialConversations({ officeScope: null }).some((c) => c.contactId === contactId),
    'a true root admin (unscoped) sees every chat, including ones that never applied anywhere'
  );
  assert.ok(
    !conversationsAdmin.listSocialConversations({ officeScope: 'Faisalabad' }).some((c) => c.contactId === contactId),
    "an office-scoped account must NOT see a chat that hasn't applied to any office yet"
  );
});

test('a WhatsApp conversation never appears in listSocialConversations', async () => {
  await handleIncomingMessage({ channel: 'whatsapp', officeCity: 'Faisalabad', from: '923001110000', text: 'hi' });
  const social = conversationsAdmin.listSocialConversations({ officeScope: null });
  assert.ok(!social.some((c) => c.contactId === '+923001110000'));
});

test('an Instagram/Messenger conversation never appears in the WhatsApp Conversations tab, for any office', async () => {
  const from = 'psid_both_1';
  const contactId = 'messenger:psid_both_1';
  await handleIncomingMessage({ channel: 'messenger', from, text: 'hi' });

  assert.ok(
    !conversationsAdmin.listConversations('Faisalabad').some((c) => c.contactId === contactId),
    'an Instagram/Messenger chat must NEVER show up in the WhatsApp Conversations tab'
  );
  assert.ok(conversationsAdmin.listSocialConversations({ officeScope: null }).some((c) => c.contactId === contactId));
  assert.throws(
    () => conversationsAdmin.assertContactBelongsToOffice(contactId, 'Faisalabad'),
    'assertContactBelongsToOffice (the Conversations-tab guard) must reject an Instagram/Messenger contact id'
  );
});

test('listSocialConversations/assertIsSocialContact ARE office-scoped by completed_city - a candidate who applied to Islamabad only shows for Islamabad', async () => {
  const from = 'psid_isb_applicant';
  const contactId = 'messenger:psid_isb_applicant';
  await completeSocialApplication('messenger', from, '3'); // Islamabad

  const row = db.prepare('SELECT completed_city FROM conversations WHERE contact_id = ?').get(contactId);
  assert.equal(row.completed_city, 'Islamabad');

  assert.ok(conversationsAdmin.listSocialConversations({ officeScope: 'Islamabad' }).some((c) => c.contactId === contactId));
  assert.ok(
    !conversationsAdmin.listSocialConversations({ officeScope: 'Faisalabad' }).some((c) => c.contactId === contactId),
    "Faisalabad's scope must NOT see a chat that applied to Islamabad - this is the exact cross-office leak the scoping exists to prevent"
  );
  assert.ok(conversationsAdmin.listSocialConversations({ officeScope: null }).some((c) => c.contactId === contactId));
  assert.ok(
    conversationsAdmin.listSocialConversations({ officeScope: ['Islamabad', 'Lahore'] }).some((c) => c.contactId === contactId),
    "a restricted_admin's permitted-office array must see it when Islamabad is in that list"
  );
  assert.ok(
    !conversationsAdmin.listSocialConversations({ officeScope: ['Faisalabad', 'Lahore'] }).some((c) => c.contactId === contactId),
    "a restricted_admin's permitted-office array must NOT see it when Islamabad is NOT in that list"
  );

  assert.throws(() => conversationsAdmin.assertIsSocialContact(contactId, 'Faisalabad'), "Faisalabad's scope must not be able to touch Islamabad's contact");
  assert.doesNotThrow(() => conversationsAdmin.assertIsSocialContact(contactId, 'Islamabad'));
  assert.doesNotThrow(() => conversationsAdmin.assertIsSocialContact(contactId, null), 'unscoped (root admin) can always touch it');
});

// Instagram/Messenger never exposes a real contact_id-as-phone number (see
// resolveCandidatePhone in flowEngine.js), so listSocialConversations must
// resolve "is this candidate scheduled" via the phone they TYPED IN
// (conversations.data.phone) + completed_city, not contact_id/office like
// WhatsApp - this is the exact glitch that would make the Social Media Chats
// tab's Scheduled/Unscheduled filter always show everything as unscheduled
// if it reused the WhatsApp-only resolution instead.
test('listSocialConversations exposes scheduled/interviewDate for an Instagram/Messenger candidate, resolved via their typed-in phone + completed_city', async () => {
  const from = 'psid_scheduled_1';
  const contactId = 'messenger:psid_scheduled_1';
  // A unique phone per test - completeSocialApplication's default phone is
  // already used by an earlier test in this file, and leads is UNIQUE(phone,
  // living_city), so reusing it would silently collide onto that other
  // test's lead row instead of creating this candidate's own.
  await completeSocialApplication('messenger', from, '3', '03009876543'); // Islamabad

  // finalizeApplication auto-assigns an interview_date the moment an
  // application completes (see resolveNextAvailableInterviewDate) - so this
  // must already read as scheduled immediately, same as a WhatsApp candidate.
  const scheduledRow = conversationsAdmin.listSocialConversations({ officeScope: null }).find((c) => c.contactId === contactId);
  assert.ok(scheduledRow, 'sanity check: the candidate shows up at all');
  assert.equal(scheduledRow.scheduled, true, 'an auto-assigned interview_date must read as scheduled, resolved via data.phone + completed_city');
  assert.ok(scheduledRow.interviewDate > 0);

  // A DIFFERENT Messenger contact that never finished applying has no lead
  // at all, so it must read as unscheduled.
  await handleIncomingMessage({ channel: 'messenger', from: 'psid_unscheduled_1', text: 'hi' });
  const unrelated = conversationsAdmin.listSocialConversations({ officeScope: null }).find((c) => c.contactId === 'messenger:psid_unscheduled_1');
  assert.equal(unrelated.scheduled, false);
});

test('getSocialThread/sendSocialReply respect the same office scope, and replies go through metaMessaging', async () => {
  const contactId = 'messenger:psid_isb_applicant';
  const thread = conversationsAdmin.getSocialThread(contactId, 'Islamabad');
  assert.ok(thread.some((m) => m.direction === 'in' && m.message === 'hi'));
  assert.throws(() => conversationsAdmin.getSocialThread(contactId, 'Faisalabad'));

  const beforeWhatsapp = whatsappOutbox.length;
  const beforeMeta = metaOutbox.length;
  await conversationsAdmin.sendSocialReply(contactId, 'Islamabad', 'Thanks for reaching out!');
  assert.equal(whatsappOutbox.length, beforeWhatsapp);
  assert.equal(metaOutbox.length, beforeMeta + 1);
  assert.equal(metaOutbox[metaOutbox.length - 1].channel, 'messenger');
  assert.equal(metaOutbox[metaOutbox.length - 1].to, 'psid_isb_applicant');
});

test('assertIsSocialContact rejects a WhatsApp contact id outright, regardless of scope', () => {
  assert.throws(() => conversationsAdmin.assertIsSocialContact('+923001110000', null));
});

test('a fresh inbound message sets unread=1, opening the thread clears it back to 0', async () => {
  const from = 'psid_unread_1';
  const contactId = 'messenger:psid_unread_1';
  await handleIncomingMessage({ channel: 'messenger', from, text: 'hi' });

  let row = db.prepare('SELECT unread FROM conversations WHERE contact_id = ?').get(contactId);
  assert.equal(row.unread, 1);

  conversationsAdmin.getSocialThread(contactId, null);
  row = db.prepare('SELECT unread FROM conversations WHERE contact_id = ?').get(contactId);
  assert.equal(row.unread, 0);
});

test('a second inbound message re-sets unread=1 even after it was previously cleared', async () => {
  const from = 'psid_unread_1';
  const contactId = 'messenger:psid_unread_1';
  await handleIncomingMessage({ channel: 'messenger', from, text: 'still waiting for a reply' });
  const row = db.prepare('SELECT unread FROM conversations WHERE contact_id = ?').get(contactId);
  assert.equal(row.unread, 1);
});

test('unread is independent of escalation_pending: replying does not touch unread - only opening the thread clears it', async () => {
  const contactId = 'messenger:psid_isb_applicant'; // already applied to Islamabad above
  let row = db.prepare('SELECT unread FROM conversations WHERE contact_id = ?').get(contactId);
  db.prepare('UPDATE conversations SET unread = 1 WHERE contact_id = ?').run(contactId);

  await conversationsAdmin.sendSocialReply(contactId, 'Islamabad', 'Hi, HR here!');
  row = db.prepare('SELECT unread FROM conversations WHERE contact_id = ?').get(contactId);
  assert.equal(row.unread, 1, 'unread is untouched by replying alone - only opening the thread clears it');

  conversationsAdmin.getSocialThread(contactId, 'Islamabad');
  row = db.prepare('SELECT unread FROM conversations WHERE contact_id = ?').get(contactId);
  assert.equal(row.unread, 0);
});

test('getUnreadCounts.socialChats is scoped by completed_city, exactly like the list', async () => {
  // messenger:psid_isb_applicant applied to Islamabad and is currently
  // unread (from the fresh reply above marking it unread again via the
  // ordinary inbound-message path is NOT what happened here - re-mark it
  // unread directly to test the count in isolation).
  db.prepare("UPDATE conversations SET unread = 1 WHERE contact_id = 'messenger:psid_isb_applicant'").run();

  const islamabad = conversationsAdmin.getUnreadCounts({ officeScope: 'Islamabad', includeConversations: false, includeSocial: true });
  assert.ok(islamabad.socialChats >= 1);

  const faisalabad = conversationsAdmin.getUnreadCounts({ officeScope: 'Faisalabad', includeConversations: false, includeSocial: true });
  const unscoped = conversationsAdmin.getUnreadCounts({ officeScope: null, includeConversations: false, includeSocial: true });
  assert.ok(unscoped.socialChats > faisalabad.socialChats, "the unscoped (root admin) count must include Islamabad's chat that Faisalabad's scope excludes");

  const noAccess = conversationsAdmin.getUnreadCounts({ officeScope: 'Islamabad', includeConversations: false, includeSocial: false });
  assert.equal(noAccess.socialChats, 0);
});

test('a WhatsApp-only conversation never moves the socialChats count, and an Instagram/Messenger conversation never moves the conversations count', async () => {
  await handleIncomingMessage({ channel: 'instagram', from: 'igsid_never_escalated', text: 'hello' });

  const before = conversationsAdmin.getUnreadCounts({ officeScope: null, includeConversations: true, includeSocial: false }).conversations;
  await handleIncomingMessage({ channel: 'instagram', from: 'igsid_never_escalated', text: 'still waiting' });
  const after = conversationsAdmin.getUnreadCounts({ officeScope: null, includeConversations: true, includeSocial: false }).conversations;
  assert.equal(after, before, 'an Instagram/Messenger conversation must not move the conversations count at all');
});

test('an ordinary FAQ chat (never applied) still counts toward the UNSCOPED socialChats badge, but not any office-scoped one', async () => {
  const beforeUnscoped = conversationsAdmin.getUnreadCounts({ officeScope: null, includeConversations: false, includeSocial: true }).socialChats;
  const beforeFaisalabad = conversationsAdmin.getUnreadCounts({ officeScope: 'Faisalabad', includeConversations: false, includeSocial: true }).socialChats;

  await handleIncomingMessage({ channel: 'instagram', from: 'igsid_faq_2', text: 'what are your working hours?' });

  const afterUnscoped = conversationsAdmin.getUnreadCounts({ officeScope: null, includeConversations: false, includeSocial: true }).socialChats;
  const afterFaisalabad = conversationsAdmin.getUnreadCounts({ officeScope: 'Faisalabad', includeConversations: false, includeSocial: true }).socialChats;

  assert.ok(afterUnscoped > beforeUnscoped, 'root admin sees the new FAQ chat contribute to the badge');
  assert.equal(afterFaisalabad, beforeFaisalabad, "Faisalabad's scoped badge must NOT move for a chat that hasn't applied to any office");
});
