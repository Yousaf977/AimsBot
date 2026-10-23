// Offline simulation of the Section 8 testing checklist that doesn't
// require real Meta/Google credentials: every outbound WhatsApp send,
// Sheets write, and Drive upload is mocked so we can drive the actual
// conversation state machine end-to-end and assert on its behavior.
//
// Run with: npm test  (uses node's built-in test runner)
//
// NOTE: this proves the conversation LOGIC is correct. It does not and
// cannot replace running the real Section 8 checklist against live Meta
// WhatsApp numbers and a real Google Sheet once credentials are configured.

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;
process.env.GROQ_API_KEY = ''; // force llm module's own fallback off; we mock it directly below

const { db, setConfig } = require('../src/db');
const whatsapp = require('../src/services/whatsapp');
const metaMessaging = require('../src/services/metaMessaging');
const googleSheets = require('../src/services/googleSheets');
const googleDrive = require('../src/services/googleDrive');
const llm = require('../src/services/llm');
const companyInfo = require('../src/services/companyInfo');
const { STAGES, TWO_DAYS_MS } = require('../src/conversation/state');
const { handleIncomingMessage } = require('../src/conversation/flowEngine');
const { nextInterviewDate, nextInterviewDayAfter } = require('../src/utils/dates');

// --- Test doubles -----------------------------------------------------------

const outbox = []; // { office, to, body, override } - override is the secondary-number { phoneNumberId, accessToken } used, if any
whatsapp.sendText = async (office, to, body, override) => {
  outbox.push({ office, to, body, override });
  return { messages: [{ id: 'mock' }] };
};
// Interactive sends are captured into the same outbox (as their body text)
// so existing assertions against lastReply()/outbox still see the
// equivalent message content regardless of whether it went out as plain
// text or as buttons/a list.
whatsapp.sendInteractiveButtons = async (office, to, { body }, override) => {
  outbox.push({ office, to, body, override });
  return { messages: [{ id: 'mock' }] };
};
whatsapp.sendInteractiveList = async (office, to, { body }, override) => {
  outbox.push({ office, to, body, override });
  return { messages: [{ id: 'mock' }] };
};
whatsapp.downloadMedia = async (office, mediaId, override) => ({
  buffer: Buffer.from('fake-file-bytes'),
  mimeType: mediaId.includes('jpg') ? 'image/jpeg' : 'application/pdf',
  _override: override,
});

const metaOutbox = []; // { channel, to, body } - Messenger/Instagram sends
metaMessaging.sendText = async (channel, to, body) => {
  metaOutbox.push({ channel, to, body });
  return { recipient_id: to, message_id: 'mock' };
};
metaMessaging.downloadAttachment = async (url) => ({
  buffer: Buffer.from('fake-file-bytes'),
  mimeType: url.includes('jpg') ? 'image/jpeg' : 'application/pdf',
});

const sheetRows = []; // captured upsertLeadRow calls
googleSheets.upsertLeadRow = async (city, lead) => {
  sheetRows.push({ city, ...lead });
  return { rowNumber: sheetRows.length + 1, updated: false };
};

googleDrive.uploadCv = async ({ filename }) => ({
  fileId: 'mock-file-id',
  link: `https://drive.google.com/mock/${filename}`,
});

// Simple keyword-based stand-in for the real Groq classifier so free-form
// question handling can be exercised without a live API key. The
// "smalltalktest" keyword specifically mirrors the REAL system prompt's
// allowSmallTalk behavior (see services/llm.js buildSystemPrompt) so the
// regression this guards against (small talk hijacking a mid-application
// field prompt - see the "hijack" test below) is exercised end-to-end, not
// just at the unit level.
llm.answerFromKnowledgeBase = async (question, knowledge, { allowSmallTalk = true } = {}) => {
  const q = (question || '').toLowerCase();
  if (q.includes('salary') || q.includes('kitni')) {
    return 'The basic salary for our Business Sales Executive role is PKR 50,000.';
  }
  if (q.includes('timing') || q.includes('hours')) {
    return 'Our working hours are 3:00 PM to 12:00 AM, Monday to Saturday.';
  }
  if (q.includes('smalltalktest')) {
    return allowSmallTalk ? 'Glad to help! Feel free to ask about our open roles, salary, or timings anytime.' : 'NOT_RELEVANT';
  }
  return 'NOT_RELEVANT';
};
llm.classifyTone = async () => ({ abusive: false });

// Seed office credentials so sendText's internal lookups don't short-circuit
// (whatsapp.sendText itself is mocked above, but keeping this realistic).
for (const city of ['Faisalabad', 'Lahore', 'Islamabad']) {
  db.prepare('UPDATE offices SET phone_number_id = ?, access_token = ? WHERE city = ?').run(
    `pnid-${city}`,
    `token-${city}`,
    city
  );
}

function lastReply() {
  return outbox[outbox.length - 1]?.body || '';
}

function lastMetaReply() {
  return metaOutbox[metaOutbox.length - 1]?.body || '';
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

// --- Checklist item 1: each office routes independently --------------------

test('checklist #1: "Hi" to each of the 3 office numbers gets the same main menu, routed to the right office', async () => {
  for (const [i, city] of ['Faisalabad', 'Lahore', 'Islamabad'].entries()) {
    const from = `92300111000${i}`;
    await handleIncomingMessage({ officeCity: city, from, text: 'Hi', media: null });
    assert.match(lastReply(), /Welcome to Aims Technologies/);
    assert.equal(outbox[outbox.length - 1].office, city);
  }
});

// --- New: a real bug found live - common real-world greeting variations must still show the actual menu ---
// (see isMenuTrigger in flowEngine.js) - covers every trigger word, every
// channel (WhatsApp AND Instagram/Messenger, per explicit request), and
// mid-conversation re-triggers, not just a fresh WhatsApp "Hi!".

test('every menu trigger word, with realistic punctuation/emoji/whitespace variations, shows the actual menu on WhatsApp', async () => {
  const variants = [
    'Hi!',
    'hii!!',
    'hi 👋',
    'menu.',
    '  Hello!  ',
    'hey?',
    'Start!',
    'salam!',
    'Assalamualaikum!',
    'assalam o alaikum.',
    'MENU',
    '👋 hi 👋',
  ];
  for (const [i, text] of variants.entries()) {
    const from = `92300222${String(i).padStart(4, '0')}`;
    await handleIncomingMessage({ officeCity: 'Faisalabad', from, text, media: null });
    const reply = lastReply();
    assert.match(reply, /Welcome to Aims Technologies/, `"${text}" must show the real menu, not a generic acknowledgment`);
    assert.match(reply, /Applying For Job/);
  }
});

test('the same greeting variations show the actual menu on Instagram AND Messenger too, not just WhatsApp', async () => {
  const variants = ['Hi!', 'hii!!', 'hi 👋', 'menu.', 'hey?'];
  for (const [i, text] of variants.entries()) {
    await handleIncomingMessage({ channel: 'instagram', from: `igsid_menutrigger_${i}`, text, media: null });
    const igReply = lastMetaReply();
    assert.match(igReply, /Welcome to Aims Technologies/, `Instagram: "${text}" must show the real menu`);
    assert.match(igReply, /Applying For Job/);

    await handleIncomingMessage({ channel: 'messenger', from: `psid_menutrigger_${i}`, text, media: null });
    const fbReply = lastMetaReply();
    assert.match(fbReply, /Welcome to Aims Technologies/, `Messenger: "${text}" must show the real menu`);
    assert.match(fbReply, /Applying For Job/);
  }
});

test('a greeting variation mid-conversation (after already applying, back at IDLE) still resets to the actual menu, on every channel', async () => {
  // WhatsApp: complete a real application first, then send a punctuated greeting.
  await completeApplication({
    officeCity: 'Faisalabad',
    from: '923005559911',
    name: 'Menu Retrigger WA',
    email: 'retrigger.wa@example.com',
    citySelection: '1',
    mediaType: 'document',
  });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from: '923005559911', text: 'Hi!', media: null });
  assert.match(lastReply(), /Welcome to Aims Technologies/);

  // Instagram: same idea, but a fresh contact just chatting (not applying) then re-greeting.
  await handleIncomingMessage({ channel: 'instagram', from: 'igsid_retrigger_1', text: 'what are your timings', media: null });
  await handleIncomingMessage({ channel: 'instagram', from: 'igsid_retrigger_1', text: 'hii!!', media: null });
  assert.match(lastMetaReply(), /Welcome to Aims Technologies/);
});

test('genuine small talk that is NOT a greeting ("thanks!") does NOT get incorrectly swept into isMenuTrigger\'s direct menu-reset path', async () => {
  const from = '923005559912';
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'thanks!', media: null });
  const reply = lastReply();
  // isMenuTrigger matching would produce the BARE menu with no "sorry" prefix
  // at all (see routeMessage) - this test's simplified LLM mock always falls
  // through to the generic fallback (which legitimately includes the menu
  // TOO, just after an apology prefix), so the real signal that
  // isMenuTrigger did NOT over-match "thanks!" is that prefix being present.
  assert.match(reply, /^I'm sorry, I couldn't quite understand that/);
});

// --- New: a second real bug found live - small talk must NEVER hijack a mid-application field prompt ---

test('small talk is answered warmly at the main menu (allowSmallTalk: true) - the ONLY place it should ever appear', async () => {
  const from = '923005559913';
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'smalltalktest please', media: null });
  assert.match(lastReply(), /Glad to help!/);
});

test('the SAME small talk, mid-application (bot is waiting for an email address), does NOT hijack the reply - the candidate still gets guided back to providing their email', async () => {
  const from = '923005559914';
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: '1', media: null }); // Applying For Job
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'Small Talk Candidate', media: null }); // name
  // Bot is now waiting for an email address - a real live bug: sending
  // something small-talk-shaped here used to get a generic "glad to help!"
  // chat reply instead of the actual email-validation retry, leaving the
  // candidate with zero guidance on what to actually do next.
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'smalltalktest please', media: null });
  const reply = lastReply();
  assert.doesNotMatch(reply, /Glad to help!/, 'small talk must NOT hijack a pending field prompt');
  assert.match(reply, /doesn't look like a valid email address/i);
});

test('small talk mid-application on Instagram is ALSO correctly suppressed, not just WhatsApp', async () => {
  const from = 'igsid_smalltalk_hijack_1';
  await handleIncomingMessage({ channel: 'instagram', from, text: 'hi', media: null });
  await handleIncomingMessage({ channel: 'instagram', from, text: '1', media: null }); // Applying For Job
  await handleIncomingMessage({ channel: 'instagram', from, text: 'IG Small Talk Candidate', media: null }); // name
  // Instagram asks for phone next (never auto-captured) - same hijack risk.
  await handleIncomingMessage({ channel: 'instagram', from, text: 'smalltalktest please', media: null });
  const reply = lastMetaReply();
  assert.doesNotMatch(reply, /Glad to help!/);
  assert.match(reply, /valid Pakistani phone number/i);
});

// --- Checklist item 2 + 8: full application, 2 file formats, phone auto-capture, plain-text format ---

async function completeApplication({ officeCity, from, name, email, citySelection, mediaType }) {
  await handleIncomingMessage({ officeCity, from, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity, from, text: '1', media: null });
  await handleIncomingMessage({ officeCity, from, text: name, media: null });
  await handleIncomingMessage({ officeCity, from, text: email, media: null });
  await handleIncomingMessage({ officeCity, from, text: citySelection, media: null });
  await handleIncomingMessage({
    officeCity,
    from,
    text: null,
    media: { type: mediaType, id: `media-${mediaType === 'document' ? 'cv.pdf' : 'cv.jpg'}`, filename: mediaType === 'document' ? 'cv.pdf' : 'cv.jpg' },
  });
  // New confirmation step: candidate must confirm details before the
  // application is actually written to the Sheet.
  return handleIncomingMessage({ officeCity, from, text: 'yes', media: null });
}

test('checklist #2 + #8: completes an application with a PDF, row captured with auto-captured +92 phone', async () => {
  const before = sheetRows.length;
  const result = await completeApplication({
    officeCity: 'Lahore',
    from: '923001234567',
    name: 'Ahmed Raza',
    email: 'ahmed@example.com',
    citySelection: '2', // Lahore
    mediaType: 'document',
  });

  assert.match(lastReply(), /Thank you, Ahmed Raza/);
  assert.equal(sheetRows.length, before + 1);
  const row = sheetRows[sheetRows.length - 1];
  assert.equal(row.city, 'Lahore');
  assert.equal(row.phone, '+923001234567'); // auto-captured, never asked, normalized
  assert.equal(row.email, 'ahmed@example.com');
  assert.match(row.cvLink, /^https:\/\/drive\.google\.com\/mock\//);
  assert.equal(result.stage, STAGES.IDLE);
});

test('checklist #2 + #8: completes a second application with a JPG image CV (different file format)', async () => {
  const before = sheetRows.length;
  await completeApplication({
    officeCity: 'Islamabad',
    from: '03211234567', // local 0-prefixed format, must still normalize correctly
    name: 'Sana Malik',
    email: 'sana@example.com',
    citySelection: '3', // Islamabad
    mediaType: 'image',
  });

  assert.equal(sheetRows.length, before + 1);
  const row = sheetRows[sheetRows.length - 1];
  assert.equal(row.phone, '+923211234567');
  assert.equal(row.city, 'Islamabad');
  assert.match(row.cvLink, /cv\.jpg$/);
});

// --- 20-day re-application cooldown (per explicit instruction, widened from
// the original 10 days) --------------------------------------------------

test('re-applying to the SAME city within 20 days of an existing interview_date does NOT get a fresh slot - the existing date is kept and the candidate is reminded of it, with NO re-ask of city/CV details already in the chat', async () => {
  const from = '923005550001';
  await completeApplication({
    officeCity: 'Faisalabad', from, name: 'Cooldown Guy', email: 'cooldown@example.com', citySelection: '1', mediaType: 'document',
  });
  const firstLead = db.prepare("SELECT interview_date FROM leads WHERE phone = '+923005550001' AND living_city = 'Faisalabad'").get();
  assert.ok(firstLead.interview_date);

  // A real glitch found live: re-triggering "Applying For Job" used to
  // unconditionally re-ask for city AND a fresh CV attachment even though,
  // within the cooldown, both get discarded the instant handleConfirmStage
  // re-detects the same cooldown. The fix short-circuits the moment the
  // (re-answered) city turns out to still be within cooldown - straight to
  // the reminder, no CV question, no separate "yes" confirmation needed.
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: '1', media: null }); // Applying For Job, again
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: '1', media: null }); // re-answer city = Faisalabad
  const reply = lastReply();

  assert.match(reply, /already have a Walk-in Interview on file/);
  assert.doesNotMatch(reply, /attach your CV|CV\/Resume/i, 'must NOT ask for the CV again - it would only be discarded');
  const secondLead = db.prepare("SELECT interview_date FROM leads WHERE phone = '+923005550001' AND living_city = 'Faisalabad'").get();
  assert.equal(secondLead.interview_date, firstLead.interview_date, 'the interview date must NOT change while within the 20-day cooldown');
});

test('re-applying to the SAME city MORE than 20 days after the existing interview_date gets rescheduled normally', async () => {
  const from = '923005550002';
  await completeApplication({
    officeCity: 'Lahore', from, name: 'Old Cooldown Guy', email: 'oldcooldown@example.com', citySelection: '2', mediaType: 'document',
  });
  // Simulate the existing interview having been scheduled 21 days ago.
  const twentyOneDaysAgo = Date.now() - 21 * 24 * 60 * 60 * 1000;
  db.prepare("UPDATE leads SET interview_date = ? WHERE phone = '+923005550002' AND living_city = 'Lahore'").run(twentyOneDaysAgo);

  const result = await completeApplication({
    officeCity: 'Lahore', from, name: 'Old Cooldown Guy', email: 'oldcooldown@example.com', citySelection: '2', mediaType: 'document',
  });

  assert.doesNotMatch(result.reply, /already have a Walk-in Interview on file/);
  assert.match(result.reply, /invited for a Walk-in Interview/);
  const updatedLead = db.prepare("SELECT interview_date FROM leads WHERE phone = '+923005550002' AND living_city = 'Lahore'").get();
  assert.notEqual(updatedLead.interview_date, twentyOneDaysAgo, 'must be rescheduled to a genuinely new date once the cooldown has passed');
});

test('applying to a DIFFERENT city is never subject to the other city\'s cooldown', async () => {
  const from = '923005550003';
  await completeApplication({
    officeCity: 'Faisalabad', from, name: 'Multi City Guy', email: 'multicity@example.com', citySelection: '1', mediaType: 'document',
  });

  const result = await completeApplication({
    officeCity: 'Islamabad', from, name: 'Multi City Guy', email: 'multicity@example.com', citySelection: '3', mediaType: 'document',
  });

  assert.doesNotMatch(result.reply, /already have a Walk-in Interview on file/);
  assert.match(result.reply, /invited for a Walk-in Interview/);
});

// --- Checklist item 3: out-of-scope question ---------------------------------

test('checklist #3: an off-topic question gets the polite "cannot answer" message + menu', async () => {
  const from = '923009999001';
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'What is the capital of France?', media: null });
  assert.match(lastReply(), /couldn't quite understand that/);
  assert.match(lastReply(), /Welcome to Aims Technologies/);
});

// --- New: a genuine apply question in free text must start the real apply flow ---
// (a real bug: "How can I apply for job?" was getting a generic "apply through
// our website or email" knowledge-base answer instead of actually collecting
// the candidate's details)

test('"How can I apply for job?" (free text, not the "1" menu key) starts the real apply flow, not a generic FAQ answer', async () => {
  await handleIncomingMessage({ channel: 'instagram', from: 'igsid_apply_intent_1', text: '😳', media: null });
  await handleIncomingMessage({ channel: 'instagram', from: 'igsid_apply_intent_1', text: 'How can I apply for job?', media: null });
  const reply = lastMetaReply();
  assert.match(reply, /full name/);
  assert.doesNotMatch(reply, /website or email/i);
});

test('other apply-intent phrasings ("any vacancies?", "I am interested") also start the apply flow instead of a generic answer', async () => {
  const from1 = '923005550101';
  await handleIncomingMessage({ officeCity: 'Faisalabad', from: from1, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from: from1, text: 'any vacancies?', media: null });
  assert.match(lastReply(), /full name/);

  const from2 = '923005550202';
  await handleIncomingMessage({ officeCity: 'Faisalabad', from: from2, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from: from2, text: 'I am interested', media: null });
  assert.match(lastReply(), /full name/);
});

// --- Checklist item 4: profanity ---------------------------------------------

test('checklist #4: profanity gets a polite redirect, not an argument or echo', async () => {
  const from = '923009999002';
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'you are a stupid bot', media: null });
  assert.match(lastReply(), /respectful conversation/i);
  assert.doesNotMatch(lastReply(), /stupid/i);
});

// --- Checklist item 5: no duplicate row on repeat contact ---------------------

test('checklist #5: messaging again after completion does not create a duplicate row, and mentions the existing application', async () => {
  const from = '923005551234';
  await completeApplication({
    officeCity: 'Faisalabad',
    from,
    name: 'Bilal Khan',
    email: 'bilal@example.com',
    citySelection: '1',
    mediaType: 'document',
  });
  const countAfterFirst = sheetRows.filter((r) => r.phone === '+923005551234').length;
  assert.equal(countAfterFirst, 1);

  // New question, same number - should NOT re-collect details or add a row.
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'what are your timings?', media: null });
  assert.match(lastReply(), /3:00 PM/);
  assert.equal(sheetRows.filter((r) => r.phone === '+923005551234').length, 1);

  // Explicitly restarting the apply flow should reference the existing application.
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: '1', media: null });
  assert.match(lastReply(), /already have an application on file with our Faisalabad team/);
});

// --- Checklist item 6: 2-day inactivity reset ---------------------------------

test('checklist #6: after 2+ days of inactivity, state resets to main menu but references the completed application', async () => {
  const from = '923006667777';
  await completeApplication({
    officeCity: 'Islamabad',
    from,
    name: 'Hina Tariq',
    email: 'hina@example.com',
    citySelection: '3',
    mediaType: 'document',
  });

  const normalizedPhone = '+923006667777';
  db.prepare('UPDATE conversations SET last_active_at = ? WHERE contact_id = ?').run(
    Date.now() - (TWO_DAYS_MS + 60_000),
    normalizedPhone
  );

  await handleIncomingMessage({ officeCity: 'Islamabad', from, text: 'hi', media: null });
  assert.match(lastReply(), /Welcome back! Your application is already on file with our Islamabad team/);
  assert.match(lastReply(), /Welcome to Aims Technologies/);

  const convo = db.prepare('SELECT * FROM conversations WHERE contact_id = ?').get(normalizedPhone);
  assert.equal(convo.stage, STAGES.MAIN_MENU);
});

// --- Checklist item 9: mid-application free-form question -------------------

test('checklist #9: a free-form salary question mid-application is answered directly, then guides back to the pending field', async () => {
  const from = '923008889999';
  await handleIncomingMessage({ officeCity: 'Lahore', from, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity: 'Lahore', from, text: '1', media: null }); // -> asks for name
  await handleIncomingMessage({ officeCity: 'Lahore', from, text: 'Zara Ahmed', media: null }); // -> asks for email

  await handleIncomingMessage({ officeCity: 'Lahore', from, text: "what's the salary?", media: null });
  assert.match(lastReply(), /PKR 50,000/);
  assert.match(lastReply(), /email address/i);

  // Conversation should still be waiting on the email field afterward.
  const convo = db.prepare('SELECT * FROM conversations WHERE contact_id = ?').get('+923008889999');
  assert.equal(convo.stage, STAGES.APPLY_EMAIL);
});

// --- Bonus: invalid email is re-asked, not silently accepted -----------------

test('invalid email format is rejected and re-asked', async () => {
  const from = '923007778888';
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: '1', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'Usman Tariq', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'not-an-email', media: null });
  assert.match(lastReply(), /doesn't look like a valid email/);
});

// --- New: a stray leading "@" (candidates pasting like a social handle) is
// silently cleaned up and accepted instead of being rejected -----------------

test('email with a stray leading "@" is accepted immediately, no re-ask needed', async () => {
  const from = '923009990000';
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: '1', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'Meena Zaidi', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: '@mirzameena602@gmail.com', media: null });
  // Should move straight on to asking for the city - not re-ask for email.
  assert.match(lastReply(), /Which city do you currently live in/);

  const convo = db.prepare('SELECT * FROM conversations WHERE contact_id = ?').get('+923009990000');
  assert.equal(JSON.parse(convo.data).email, 'mirzameena602@gmail.com');
});

// --- New: an email that's still broken even after stripping "@" gets a
// targeted hint instead of the generic "not valid" message -------------------

test('email with only "@" characters (nothing salvageable) gets the stray-@ specific hint', async () => {
  const from = '923009991111';
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: '1', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'Ali Zafar', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: '@@gmail.com', media: null });
  assert.match(lastReply(), /extra "@"/);
});

// --- New: city abbreviations are accepted, not just 1/2/3 or the full name ---

test('city abbreviation "isb" is accepted for Islamabad', async () => {
  const from = '923001112222';
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: '1', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'Bilal Ahmed', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'bilal@example.com', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'isb', media: null });
  assert.match(lastReply(), /Please attach your CV/);
  assert.match(lastReply(), /as a WhatsApp attachment/); // WhatsApp candidates DO get this wording

  const convo = db.prepare('SELECT * FROM conversations WHERE contact_id = ?').get('+923001112222');
  assert.equal(JSON.parse(convo.data).livingCity, 'Islamabad');
});

// --- New: confirmation step - candidate asks to change a field before finalizing ---

test('confirmation step: candidate corrects their email before the application is finalized, and the interview invite uses the right name', async () => {
  const from = '923004445555';
  const before = sheetRows.length;

  await handleIncomingMessage({ officeCity: 'Islamabad', from, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity: 'Islamabad', from, text: '1', media: null });
  await handleIncomingMessage({ officeCity: 'Islamabad', from, text: 'Fatima Noor', media: null });
  await handleIncomingMessage({ officeCity: 'Islamabad', from, text: 'typo@example.com', media: null });
  await handleIncomingMessage({ officeCity: 'Islamabad', from, text: '3', media: null });
  await handleIncomingMessage({
    officeCity: 'Islamabad',
    from,
    text: null,
    media: { type: 'document', id: 'media-cv.pdf', filename: 'cv.pdf' },
  });

  // Should now be showing a confirmation summary, not finalized yet.
  assert.match(lastReply(), /Are these correct/);
  assert.equal(sheetRows.length, before);

  // Candidate asks to fix their email instead of confirming.
  await handleIncomingMessage({ officeCity: 'Islamabad', from, text: 'change email', media: null });
  assert.match(lastReply(), /update your email/i);
  await handleIncomingMessage({ officeCity: 'Islamabad', from, text: 'fatima@example.com', media: null });
  assert.match(lastReply(), /Are these correct/);
  assert.match(lastReply(), /fatima@example\.com/);

  // Now confirm - application should finalize AND an interview invite should follow.
  await handleIncomingMessage({ officeCity: 'Islamabad', from, text: 'yes', media: null });

  assert.equal(sheetRows.length, before + 1);
  const row = sheetRows[sheetRows.length - 1];
  assert.equal(row.email, 'fatima@example.com');
  assert.equal(row.city, 'Islamabad');

  const reply = lastReply();
  assert.match(reply, /Thank you, Fatima Noor/);
  assert.match(reply, /Dear Fatima Noor!/); // interview invite uses the correct candidate's name
  assert.match(reply, /Walk-in Interview/);
  assert.match(reply, /Plot # 81, Street 10/); // Islamabad office address pulled from knowledge base

  const convo = db.prepare('SELECT * FROM conversations WHERE contact_id = ?').get('+923004445555');
  assert.equal(convo.stage, STAGES.IDLE);
});

// --- New: office location questions answer only the named city, with a maps link ---

test('free-form "isb office location" answers only Islamabad, with a clickable Google Maps link', async () => {
  const from = '923002223333';
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'isb office location', media: null });

  const reply = lastReply();
  assert.match(reply, /Islamabad Office/);
  assert.match(reply, /Plot # 81, Street 10/); // Islamabad address, not the other two
  assert.doesNotMatch(reply, /ChenOne Road/); // Faisalabad address should NOT appear
  assert.doesNotMatch(reply, /Ali Trade Center/); // Lahore address should NOT appear
  assert.match(reply, /Google Maps: https:\/\//);
});

test('a generic location question with no city named asks which office instead of listing all 3', async () => {
  const from = '923002224444';
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'what is your office location?', media: null });

  const reply = lastReply();
  assert.match(reply, /Which office's location/);
  assert.doesNotMatch(reply, /ChenOne Road/);
  assert.doesNotMatch(reply, /Plot # 81/);
});

// --- New: interview result questions get a fixed "HR will share it" reply
// with the right office's direct HR number, never a guessed-at answer ------

test('"what\'s my interview result" resolves to the office being messaged (no city needed in the text) and gives ONLY that office\'s HR number', async () => {
  const from = '923002226666';
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: "what's my interview result?", media: null });

  const reply = lastReply();
  assert.match(reply, /HR will share the result with you shortly/);
  assert.match(reply, /\+92 331 0246789/); // Faisalabad's HR contact number
  assert.doesNotMatch(reply, /\+92 301 0246789/); // Lahore's - must NOT appear
  assert.doesNotMatch(reply, /\+92 329 0246789/); // Islamabad's - must NOT appear
});

test('naming a different city in the result question overrides which office it was sent to', async () => {
  const from = '923002227777';
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'lahore interview result kya hua', media: null });

  const reply = lastReply();
  assert.match(reply, /HR will share the result with you shortly/);
  assert.match(reply, /\+92 301 0246789/); // Lahore's number, even though sent to Faisalabad's number
});

test('Office Locations (option 2) asks which office, then answers only that one', async () => {
  const from = '923002225555';
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: '2', media: null }); // Office Locations - now a direct top-level option
  assert.match(lastReply(), /Which office's location/);

  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'Lahore', media: null });
  const reply = lastReply();
  assert.match(reply, /Lahore Office/);
  assert.match(reply, /Ali Trade Center/);
  assert.doesNotMatch(reply, /ChenOne Road/);
});

// --- New: multiple open roles - candidate picks which one they're applying for ---
// (placed last since it changes the shared knowledge base's openRoles for the rest of the file)

test('with multiple open roles, candidate picks one and it is recorded correctly on the Sheet row', async () => {
  companyInfo.updateKnowledge({
    openRoles: [
      { title: 'Business Sales Executive', shortName: 'BSE' },
      { title: 'Customer Support Representative', shortName: 'CSR' },
    ],
  });

  const from = '923006668888';
  const before = sheetRows.length;

  await handleIncomingMessage({ officeCity: 'Lahore', from, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity: 'Lahore', from, text: '1', media: null });
  assert.match(lastReply(), /hiring for multiple roles/);
  assert.match(lastReply(), /1\. Business Sales Executive/);
  assert.match(lastReply(), /2\. Customer Support Representative/);

  await handleIncomingMessage({ officeCity: 'Lahore', from, text: '2', media: null }); // picks CSR
  assert.match(lastReply(), /To apply for Customer Support Representative/);

  await handleIncomingMessage({ officeCity: 'Lahore', from, text: 'Hassan Raza', media: null });
  await handleIncomingMessage({ officeCity: 'Lahore', from, text: 'hassan@example.com', media: null });
  await handleIncomingMessage({ officeCity: 'Lahore', from, text: '2', media: null }); // Lahore city
  await handleIncomingMessage({
    officeCity: 'Lahore',
    from,
    text: null,
    media: { type: 'document', id: 'media-cv.pdf', filename: 'cv.pdf' },
  });
  assert.match(lastReply(), /Role: Customer Support Representative/);

  await handleIncomingMessage({ officeCity: 'Lahore', from, text: 'yes', media: null });

  assert.equal(sheetRows.length, before + 1);
  const row = sheetRows[sheetRows.length - 1];
  assert.equal(row.jobAppliedFor, 'Customer Support Representative');
  assert.match(lastReply(), /Thank you, Hassan Raza/);

  // Reset back to a single role so any tests appended after this one aren't
  // unexpectedly routed through the role-selection stage.
  companyInfo.updateKnowledge({
    openRoles: [{ title: 'Business Sales Executive', shortName: 'BSE' }],
  });
});

// --- New: roles with their own salary/working hours are listed separately, not collapsed into one wrong figure ---

test('option 4 (Basic Salary) lists each role separately when roles have DIFFERENT salaries set', async () => {
  companyInfo.updateKnowledge({
    openRoles: [
      { title: 'Business Sales Executive', shortName: 'BSE', salary: 50000 },
      { title: 'Team Lead', shortName: 'TL', salary: 80000 },
    ],
  });

  const from = '923006669001';
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: '4', media: null });
  const reply = lastReply();
  assert.match(reply, /Business Sales Executive: PKR 50000/);
  assert.match(reply, /Team Lead: PKR 80000/);

  companyInfo.updateKnowledge({ openRoles: [{ title: 'Business Sales Executive', shortName: 'BSE' }] });
});

test('option 4 (Basic Salary) still gives ONE combined answer when all roles share the same salary (including the default, unset ones)', async () => {
  companyInfo.updateKnowledge({
    openRoles: [
      { title: 'Business Sales Executive', shortName: 'BSE' },
      { title: 'Customer Support Representative', shortName: 'CSR' },
    ],
  });

  const from = '923006669002';
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: '4', media: null });
  const reply = lastReply();
  assert.match(reply, /The basic salary for our Business Sales Executive\/Customer Support Representative role is PKR/);
  assert.doesNotMatch(reply, /Basic salary by role/);

  companyInfo.updateKnowledge({ openRoles: [{ title: 'Business Sales Executive', shortName: 'BSE' }] });
});

test('option 3 (Office Timings) lists each role separately when roles have DIFFERENT working hours set', async () => {
  companyInfo.updateKnowledge({
    openRoles: [
      { title: 'Business Sales Executive', shortName: 'BSE', workingHours: '3:00 PM to 12:00 AM' },
      { title: 'Morning Shift Rep', shortName: 'MSR', workingHours: '9:00 AM to 6:00 PM' },
    ],
  });

  const from = '923006669003';
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: '3', media: null });
  const reply = lastReply();
  assert.match(reply, /Business Sales Executive: 3:00 PM to 12:00 AM/);
  assert.match(reply, /Morning Shift Rep: 9:00 AM to 6:00 PM/);

  companyInfo.updateKnowledge({ openRoles: [{ title: 'Business Sales Executive', shortName: 'BSE' }] });
});

// --- New: repeated failure on a pending field stops repeating the same prompt ---

test('after repeated invalid input on the same field, the bot stops repeating the identical prompt and reframes around scheduling the interview', async () => {
  const from = '923007779999';
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: '1', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'Ayesha Malik', media: null });

  // First invalid email attempt -> the normal validation message.
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'not-an-email', media: null });
  assert.match(lastReply(), /doesn't look like a valid email/);

  // Second invalid attempt in a row -> escalates to the "so I can schedule your interview" framing.
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'still not an email', media: null });
  assert.match(lastReply(), /schedule your interview/);
  assert.match(lastReply(), /email address/);

  // Providing it correctly still works and moves the flow forward normally.
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'ayesha@example.com', media: null });
  assert.match(lastReply(), /Which city do you currently live in/);
});

// --- New: backing out mid-application must never be swallowed as a field value ---

test('"I don\'t want to apply" at the name step cancels the application instead of being saved as the candidate\'s name', async () => {
  const from = '923005556666';
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: '1', media: null }); // Applying For Job
  assert.match(lastReply(), /full name/);

  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: "I don't want to apply", media: null });
  const reply = lastReply();
  assert.match(reply, /application has been cancelled/i);
  assert.match(reply, /Welcome to Aims Technologies/); // dropped straight back to the main menu
  assert.doesNotMatch(reply, /email address/); // must NOT have been treated as the name and advanced to asking for email

  const row = db.prepare('SELECT stage, data FROM conversations WHERE contact_id = ?').get('+923005556666');
  assert.equal(row.stage, STAGES.MAIN_MENU);
  assert.equal(JSON.parse(row.data).name, undefined);
});

// --- New: an explicit excuse for email/CV skips that field rather than blocking the interview ---

test('an excuse at the email step ("I don\'t have an email") skips it and still proceeds to the city question', async () => {
  const from = '923005557777';
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: '1', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'Bilal Ahmed', media: null });

  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: "I don't have an email", media: null });
  const reply = lastReply();
  assert.match(reply, /proceed without an email/i);
  assert.match(reply, /Which city do you currently live in/);
});

test('an excuse at the CV step ("I lost my CV") skips it, tells them to bring a hard copy, and the interview is still scheduled', async () => {
  const before = sheetRows.length;
  const from = '923005558888';
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: '1', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'Zara Sheikh', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'zara@example.com', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: '1', media: null }); // Faisalabad

  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: "I lost my CV, don't have it right now", media: null });
  const skipReply = lastReply();
  assert.match(skipReply, /bring a hard copy/i);
  assert.match(skipReply, /No CV \(will bring a hard copy to the interview\)/);
  assert.doesNotMatch(skipReply, /CV: Received/);

  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'yes', media: null });
  const confirmReply = lastReply();
  assert.match(confirmReply, /Thank you, Zara Sheikh/);
  assert.match(confirmReply, /Walk-in Interview/); // interview invite still sent, unblocked by the missing CV

  assert.equal(sheetRows.length, before + 1);
  const row = sheetRows[sheetRows.length - 1];
  assert.equal(row.cvLink, null);
  assert.match(row.notes, /bring a hard copy/i);
});

test('repeated failed CV attempts with no explicit excuse eventually fall back to "bring it in person" rather than looping forever', async () => {
  const from = '923005559999';
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: '1', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'Usman Tariq', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'usman@example.com', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: '2', media: null }); // Lahore

  // 1st failure -> normal validation message.
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'hmm', media: null });
  assert.match(lastReply(), /didn't receive a file/);
  // 2nd failure -> firm reminder (same threshold as the email/other fields).
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'still nothing', media: null });
  assert.match(lastReply(), /schedule your interview/);
  // 3rd failure -> gives up waiting for the file and moves on.
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'nope', media: null });
  assert.match(lastReply(), /bring a hard copy/i);
});

// --- New: mild insults ("are you dumb") get a calm professional decline, not confusion ---

test('"are you dumb" gets a professional decline, not the generic clarification message', async () => {
  const from = '923001119999';
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'are you dumb', media: null });
  const reply = lastReply();
  assert.match(reply, /can't respond to that/i);
  assert.doesNotMatch(reply, /couldn't quite understand/i);
  assert.doesNotMatch(reply, /dumb/i);
});

// --- New: frustration/complaints get an empathetic acknowledgment, not the generic "couldn't understand" ---

test('a frustrated/complaining message gets an empathetic acknowledgment instead of the generic clarification fallback', async () => {
  const from = '923005550909';
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'menu', media: null });
  await handleIncomingMessage({
    officeCity: 'Faisalabad',
    from,
    text: 'nobody is replying to me, this is so unprofessional',
    media: null,
  });
  const reply = lastReply();
  assert.match(reply, /understand the frustration/i);
  assert.doesNotMatch(reply, /couldn't quite understand/i);
});

test('a genuinely off-topic question still gets the plain "cannot answer" fallback, not the frustration message', async () => {
  const from = '923005550910';
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'what is the capital of France?', media: null });
  const reply = lastReply();
  assert.match(reply, /couldn't quite understand/i);
  assert.doesNotMatch(reply, /understand the frustration/i);
});

// --- New: max 80 interviews/day per office - the 81st rolls over to the next available day ---

function seedFullDayOfInterviews(city, dateObj, count) {
  const now = Date.now();
  for (let i = 0; i < count; i++) {
    db.prepare(
      `INSERT INTO leads (phone, channel, name, living_city, interview_date, created_at, updated_at)
       VALUES (?, 'whatsapp', ?, ?, ?, ?, ?)`
    ).run(`+92300${city.length}${String(i).padStart(6, '0')}`, `Seed ${i}`, city, dateObj.getTime(), now, now);
  }
}

test('the 81st candidate for one office on an already-full day gets rolled over to the next available day automatically', async () => {
  const targetDay = nextInterviewDate(new Date());
  seedFullDayOfInterviews('Faisalabad', targetDay, 80);

  await completeApplication({
    officeCity: 'Faisalabad',
    from: '923005551001',
    name: 'Overflow Candidate',
    email: 'overflow@example.com',
    citySelection: '1', // Faisalabad
    mediaType: 'document',
  });

  const row = db.prepare('SELECT interview_date FROM leads WHERE phone = ?').get('+923005551001');
  assert.ok(row.interview_date, 'an interview date must still be assigned, not skipped entirely');

  const bookedDay = new Date(row.interview_date);
  const sameCalendarDayAsTarget =
    bookedDay.getFullYear() === targetDay.getFullYear() &&
    bookedDay.getMonth() === targetDay.getMonth() &&
    bookedDay.getDate() === targetDay.getDate();
  assert.ok(!sameCalendarDayAsTarget, "the 81st candidate must NOT land on the already-full day");
  assert.ok(bookedDay.getTime() > targetDay.getTime(), 'must roll forward to a LATER day, never earlier');
});

test('a full day for one office does not affect a DIFFERENT office - its candidates still get that same day', async () => {
  const targetDay = nextInterviewDate(new Date());
  seedFullDayOfInterviews('Lahore', targetDay, 80);

  await completeApplication({
    officeCity: 'Islamabad',
    from: '923005551002',
    name: 'Unaffected Candidate',
    email: 'unaffected@example.com',
    citySelection: '3', // Islamabad - a different office than the one that's full
    mediaType: 'document',
  });

  const row = db.prepare('SELECT interview_date FROM leads WHERE phone = ?').get('+923005551002');
  const bookedDay = new Date(row.interview_date);
  assert.equal(bookedDay.getFullYear(), targetDay.getFullYear());
  assert.equal(bookedDay.getMonth(), targetDay.getMonth());
  assert.equal(bookedDay.getDate(), targetDay.getDate());
});

test('under the 80/day cap, a candidate still gets the normal next available day, not pushed forward', async () => {
  const targetDay = nextInterviewDate(new Date());
  const dayStart = new Date(targetDay);
  dayStart.setHours(0, 0, 0, 0);
  const dayEnd = dayStart.getTime() + 24 * 60 * 60 * 1000;
  // Earlier tests in this file may have already booked Islamabad on this
  // same calendar day - top up to exactly one seat free (79 of 80) instead
  // of assuming a clean slate, so this test is robust regardless of run order.
  const existing = db
    .prepare('SELECT COUNT(*) AS n FROM leads WHERE living_city = ? AND interview_date >= ? AND interview_date < ?')
    .get('Islamabad', dayStart.getTime(), dayEnd).n;
  seedFullDayOfInterviews('Islamabad', targetDay, 79 - existing); // top up to one seat still free

  await completeApplication({
    officeCity: 'Islamabad',
    from: '923005551003',
    name: 'Last Seat Candidate',
    email: 'lastseat@example.com',
    citySelection: '3',
    mediaType: 'document',
  });

  const row = db.prepare('SELECT interview_date FROM leads WHERE phone = ?').get('+923005551003');
  const bookedDay = new Date(row.interview_date);
  assert.equal(bookedDay.getFullYear(), targetDay.getFullYear());
  assert.equal(bookedDay.getMonth(), targetDay.getMonth());
  assert.equal(bookedDay.getDate(), targetDay.getDate());
});

// --- New: Messenger/Instagram - no auto-captured phone, so it must be asked ---

test('Messenger candidate is asked for their phone number (never on WhatsApp) and completes the full apply flow', async () => {
  const psid = '7788990011';
  const before = sheetRows.length;

  await handleIncomingMessage({ channel: 'messenger', from: psid, text: 'menu', media: null });
  assert.match(lastMetaReply(), /Welcome to Aims Technologies/);

  await handleIncomingMessage({ channel: 'messenger', from: psid, text: '1', media: null });
  assert.match(lastMetaReply(), /What is your full name/);

  await handleIncomingMessage({ channel: 'messenger', from: psid, text: 'Sana Iqbal', media: null });
  // Messenger has no auto-captured phone number - must be asked explicitly.
  assert.match(lastMetaReply(), /best WhatsApp\/phone number/);

  await handleIncomingMessage({ channel: 'messenger', from: psid, text: 'not a phone', media: null });
  assert.match(lastMetaReply(), /doesn't look like a valid Pakistani phone number/);

  await handleIncomingMessage({ channel: 'messenger', from: psid, text: '03211234567', media: null });
  assert.match(lastMetaReply(), /email address/i);

  await handleIncomingMessage({ channel: 'messenger', from: psid, text: 'sana@example.com', media: null });
  await handleIncomingMessage({ channel: 'messenger', from: psid, text: 'Lahore', media: null });
  assert.match(lastMetaReply(), /attach your CV/i);
  // Messenger/Instagram candidates never sent anything over WhatsApp - the
  // CV prompt must not tell them to attach it "as a WhatsApp attachment".
  assert.ok(!lastMetaReply().includes('WhatsApp attachment'));

  await handleIncomingMessage({
    channel: 'messenger',
    from: psid,
    text: null,
    media: { type: 'document', url: 'https://scontent.xx.fbcdn.net/mock-cv.pdf', filename: null },
  });
  assert.match(lastMetaReply(), /Phone: \+923211234567/);
  assert.match(lastMetaReply(), /Are these correct/);

  await handleIncomingMessage({ channel: 'messenger', from: psid, text: 'yes', media: null });

  assert.equal(sheetRows.length, before + 1);
  const row = sheetRows[sheetRows.length - 1];
  assert.equal(row.phone, '+923211234567'); // typed & normalized, not the raw PSID
  assert.equal(row.city, 'Lahore');
  assert.match(row.cvLink, /^https:\/\/drive\.google\.com\/mock\//);
  assert.match(lastMetaReply(), /Thank you, Sana Iqbal/);

  const convo = db.prepare('SELECT * FROM conversations WHERE contact_id = ?').get('messenger:7788990011');
  assert.equal(convo.channel, 'messenger');
  assert.equal(convo.stage, STAGES.IDLE);
});

test('Instagram "Hi" is routed independently of WhatsApp/Messenger conversations for the same-looking ID', async () => {
  const igsid = '7788990011'; // deliberately the same raw ID as the Messenger test above
  await handleIncomingMessage({ channel: 'instagram', from: igsid, text: 'hi', media: null });
  assert.match(lastMetaReply(), /Welcome to Aims Technologies/);

  const convo = db.prepare('SELECT * FROM conversations WHERE contact_id = ?').get('instagram:7788990011');
  assert.equal(convo.channel, 'instagram');
  assert.equal(convo.stage, STAGES.MAIN_MENU);
  // Confirms channel-prefixing keeps this a totally separate conversation
  // from the Messenger one that used the same raw platform ID.
  assert.equal(convo.application_completed, 0);
});

// --- Candidate questions during an application (campaign-critical) ---------
// A question the bot can't answer while it is waiting for a field must NOT be
// treated as that field's answer - previously it burned the retry ladder and
// the candidate got booked for an interview with their question unanswered.

test('an unanswerable question mid-application is deferred: field stays pending, NO interview booked, chat flagged for HR', async () => {
  const from = '923007770001';
  await handleIncomingMessage({ officeCity: 'Lahore', from, text: 'Applying For Job', media: null });
  await handleIncomingMessage({ officeCity: 'Lahore', from, text: 'Deferral Test Candidate', media: null });
  let convo = db.prepare('SELECT * FROM conversations WHERE contact_id = ?').get('+923007770001');
  assert.equal(convo.stage, STAGES.APPLY_EMAIL, 'precondition: bot is waiting for the email address');

  await handleIncomingMessage({ officeCity: 'Lahore', from, text: 'do I need to bring my CNIC on the day?', media: null });
  const reply = lastReply();
  assert.match(reply, /passed it to our team/, 'candidate is told honestly that a person will answer');
  assert.match(reply, /email/i, 'the pending field is asked for again');

  convo = db.prepare('SELECT * FROM conversations WHERE contact_id = ?').get('+923007770001');
  assert.equal(convo.stage, STAGES.APPLY_EMAIL, 'the question must not advance or consume the email step');
  assert.equal(convo.escalation_pending, 1, 'HR is flagged to answer it');
  assert.equal(convo.application_completed, 0, 'no application completed');
  const lead = db.prepare("SELECT interview_date FROM leads WHERE phone = '+923007770001'").get();
  assert.equal(lead, undefined, 'no lead / interview created while the question is unanswered');
});

test('an unanswerable question at the MAIN MENU keeps the plain "couldn\'t understand" fallback (no HR escalation)', async () => {
  const from = '923007770002';
  await handleIncomingMessage({ officeCity: 'Islamabad', from, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity: 'Islamabad', from, text: 'what is the weather like on mars today?', media: null });
  assert.match(lastReply(), /couldn't quite understand/);
  const convo = db.prepare('SELECT * FROM conversations WHERE contact_id = ?').get('+923007770002');
  assert.equal(convo.escalation_pending, 0);
});

test('salary answers are PER OFFICE when offices pay different amounts for the same role (all 3 cities listed)', async () => {
  const original = JSON.parse(JSON.stringify(companyInfo.getKnowledge()));
  try {
    const k = JSON.parse(JSON.stringify(original));
    k.offices.Faisalabad.roles = { [k.openRoles[0].title]: { salary: 52000 } };
    k.offices.Lahore.roles = { [k.openRoles[0].title]: { salary: 47000 } };
    k.offices.Islamabad.roles = { [k.openRoles[0].title]: { salary: 60000 } };
    companyInfo.updateKnowledge(k);

    await handleIncomingMessage({ officeCity: 'Lahore', from: '923007770003', text: 'menu', media: null });
    await handleIncomingMessage({ officeCity: 'Lahore', from: '923007770003', text: '4', media: null });
    const reply = lastReply();
    assert.match(reply, /Faisalabad - .*PKR 52000/);
    assert.match(reply, /Lahore - .*PKR 47000/);
    assert.match(reply, /Islamabad - .*PKR 60000/);
  } finally {
    companyInfo.updateKnowledge(original);
  }
});

test('interview invite uses the CURRENT shift hours from Company Info, not a hardcoded value - a real glitch found live', async () => {
  const original = JSON.parse(JSON.stringify(companyInfo.getKnowledge()));
  try {
    const k = JSON.parse(JSON.stringify(original));
    k.offices.Islamabad.roles = { [k.openRoles[0].title]: { workingHours: '11:00 AM to 8:00 PM, Monday to Saturday' } };
    companyInfo.updateKnowledge(k);

    await completeApplication({
      officeCity: 'Islamabad',
      from: '923007770010',
      name: 'Shift Hours Test',
      email: 'shifttest@example.com',
      citySelection: '3', // Islamabad
      mediaType: 'document',
    });

    const reply = lastReply();
    assert.match(reply, /11:00 AM to 8:00 PM, Monday to Saturday/, 'the invite must quote the NEW hours set in Company Info');
    assert.doesNotMatch(reply, /3:00 PM to 12:00 AM/, 'the invite must NOT quote the old hardcoded default once Company Info has a different value');
  } finally {
    companyInfo.updateKnowledge(original);
  }
});

test('"already have an interview" reminder also uses the current shift hours, not the hardcoded default', async () => {
  const original = JSON.parse(JSON.stringify(companyInfo.getKnowledge()));
  try {
    const k = JSON.parse(JSON.stringify(original));
    k.offices.Lahore.roles = { [k.openRoles[0].title]: { workingHours: '9:00 AM to 6:00 PM, Monday to Saturday' } };
    companyInfo.updateKnowledge(k);

    const from = '923007770011';
    await completeApplication({
      officeCity: 'Lahore',
      from,
      name: 'Cooldown Hours Test',
      email: 'cooldownhours@example.com',
      citySelection: '2', // Lahore
      mediaType: 'document',
    });
    // Re-trigger "Applying For Job" within the cooldown window: the generic
    // "already have an application" nudge fires first and re-asks for city
    // (see enterApplyFlow's bottom branch) - re-answering the SAME city is
    // what actually surfaces the specific interview-cooldown reminder.
    await handleIncomingMessage({ officeCity: 'Lahore', from, text: 'menu', media: null });
    await handleIncomingMessage({ officeCity: 'Lahore', from, text: '1', media: null });
    await handleIncomingMessage({ officeCity: 'Lahore', from, text: '2', media: null }); // Lahore again

    const reply = lastReply();
    assert.match(reply, /already have a Walk-in Interview/);
    assert.match(reply, /9:00 AM to 6:00 PM, Monday to Saturday/, 'must quote the current hours, not the hardcoded default');
    assert.doesNotMatch(reply, /3pm to 12am/);
  } finally {
    companyInfo.updateKnowledge(original);
  }
});

// --- New: Admin Settings -> Message Templates lets an admin customize the
// Walk-in Interview invite's wording via {{placeholders}} (see routes/admin.js
// GET/PUT /message-templates/interview-invite, conversation/messages.js
// interviewInvite) - must actually flow through to the real sent message,
// substituting every placeholder correctly, and fall back to the built-in
// default once un-set again.

test('a custom interview invite template (set via Message Templates) is used verbatim with placeholders substituted, and reverting restores the default wording', async () => {
  const customTemplate = 'Hello {{name}}! CUSTOM TEMPLATE - your interview is on {{date}}, shift {{shiftHours}}, at {{address}}. Call {{callNumber}} or see {{website}}.{{locationLine}}';
  setConfig('interview_invite_template', customTemplate);
  try {
    await completeApplication({
      officeCity: 'Faisalabad',
      from: '923008880001',
      name: 'Template Test Candidate',
      email: 'templatetest@example.com',
      citySelection: '1',
      mediaType: 'document',
    });
    const reply = lastReply();
    assert.match(reply, /CUSTOM TEMPLATE/, 'must use the custom template, not the default wording');
    assert.match(reply, /Hello Template Test Candidate!/, '{{name}} must be substituted');
    assert.doesNotMatch(reply, /\{\{\w+\}\}/, 'no raw {{placeholder}} should ever leak into a sent message');
    assert.doesNotMatch(reply, /Dear Template Test Candidate!\s*\n\s*\n\s*Thank you for showing interest/, 'the hardcoded default wording must NOT appear once a custom template is set');
  } finally {
    db.prepare("DELETE FROM config WHERE key = 'interview_invite_template'").run();
  }

  // Reverted: the SAME flow now must use the original built-in default again.
  await completeApplication({
    officeCity: 'Faisalabad',
    from: '923008880002',
    name: 'Template Revert Candidate',
    email: 'templaterevert@example.com',
    citySelection: '1',
    mediaType: 'document',
  });
  const revertedReply = lastReply();
  assert.match(revertedReply, /Dear Template Revert Candidate!/);
  assert.match(revertedReply, /Thank you for showing interest! You're invited for a Walk-in Interview/);
  assert.doesNotMatch(revertedReply, /CUSTOM TEMPLATE/);
});

// --- New: an office can have a SECOND real WhatsApp number (e.g. Islamabad's
// new "usaf" number) - every reply (bot AND a simulated HR manual reply) must
// go back out via that SAME secondary number, never the office's primary
// one, or the candidate would see the reply arrive from an unrelated contact.

test('a message arriving via a secondary WhatsApp number routes to its office, and every reply goes out via that SAME secondary number', async () => {
  whatsapp.addSecondaryNumber('Islamabad', {
    phoneNumberId: 'pnid-islamabad-secondary',
    accessToken: 'token-islamabad-secondary',
    label: 'usaf',
  });
  try {
    // webhook.js resolves the inbound office via getOfficeByPhoneNumberId -
    // confirm a secondary number's id resolves to the real Islamabad office,
    // carrying the secondary credentials alongside it.
    const resolved = whatsapp.getOfficeByPhoneNumberId('pnid-islamabad-secondary');
    assert.equal(resolved.city, 'Islamabad');
    assert.equal(resolved._inboundPhoneNumberId, 'pnid-islamabad-secondary');
    assert.equal(resolved._inboundAccessToken, 'token-islamabad-secondary');

    const from = '923009990001';
    await handleIncomingMessage({
      officeCity: resolved.city,
      from,
      text: 'Hi',
      media: null,
      inboundPhoneNumberId: resolved._inboundPhoneNumberId,
    });
    assert.match(lastReply(), /Welcome to Aims Technologies/);
    assert.equal(outbox[outbox.length - 1].office, 'Islamabad');
    assert.deepEqual(outbox[outbox.length - 1].override, {
      phoneNumberId: 'pnid-islamabad-secondary',
      accessToken: 'token-islamabad-secondary',
    });

    // A second inbound message on the same thread must still resolve to the
    // same secondary override - not just the first message after webhook routing.
    await handleIncomingMessage({
      officeCity: resolved.city,
      from,
      text: 'menu',
      media: null,
      inboundPhoneNumberId: resolved._inboundPhoneNumberId,
    });
    assert.deepEqual(outbox[outbox.length - 1].override, {
      phoneNumberId: 'pnid-islamabad-secondary',
      accessToken: 'token-islamabad-secondary',
    });

    // Simulated HR manual reply (the Conversations inbox "human takeover"
    // path, conversationsAdmin.js's sendHumanReply) must ALSO go out via the
    // secondary number, resolved from conversations.inbound_phone_number_id -
    // not Islamabad's primary pnid-Islamabad/token-Islamabad.
    const conversationsAdmin = require('../src/services/conversationsAdmin');
    const contactId = `+92${from.slice(2)}`; // flowEngine's normalizePakistaniPhone output, used as conversations.contact_id
    db.prepare('UPDATE conversations SET human_takeover = 1 WHERE contact_id = ?').run(contactId);
    await conversationsAdmin.sendHumanReply(contactId, 'Islamabad', 'HR here, following up!');
    assert.deepEqual(outbox[outbox.length - 1].override, {
      phoneNumberId: 'pnid-islamabad-secondary',
      accessToken: 'token-islamabad-secondary',
    });

    // A plain inbound message on Islamabad's PRIMARY number must be unaffected
    // (no override at all) - the secondary number is additive, not a replacement.
    await handleIncomingMessage({ officeCity: 'Islamabad', from: '923009990002', text: 'Hi', media: null });
    assert.equal(outbox[outbox.length - 1].override, undefined);
  } finally {
    whatsapp.removeSecondaryNumber('pnid-islamabad-secondary');
  }
});
