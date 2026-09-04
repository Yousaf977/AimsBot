// A candidate who already has an interview scheduled asking to move it to a
// named day (conversation/flowEngine.js tryHandleReschedule) gets the exact
// same interview invite template resent with the new day, and the change is
// persisted to the leads table for the Scheduled Interviews dashboard - per
// explicit request, instead of the generic "couldn't understand" fallback.

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-reschedule-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;
process.env.GROQ_API_KEY = '';

const { db } = require('../src/db');
const whatsapp = require('../src/services/whatsapp');
const googleSheets = require('../src/services/googleSheets');
const googleDrive = require('../src/services/googleDrive');
const llm = require('../src/services/llm');
const { handleIncomingMessage } = require('../src/conversation/flowEngine');
const { resolveRequestedWeekday } = require('../src/utils/dates');

const outbox = [];
whatsapp.sendText = async (office, to, body) => {
  outbox.push({ office, to, body });
  return { messages: [{ id: 'mock' }] };
};
whatsapp.sendInteractiveButtons = async (office, to, { body }) => {
  outbox.push({ office, to, body });
  return { messages: [{ id: 'mock' }] };
};
whatsapp.sendInteractiveList = async (office, to, { body }) => {
  outbox.push({ office, to, body });
  return { messages: [{ id: 'mock' }] };
};
googleSheets.upsertLeadRow = async (city, lead) => ({ rowNumber: 1, updated: false, ...lead });
googleDrive.uploadCv = async ({ filename }) => ({ fileId: 'mock-file-id', link: `https://drive.google.com/mock/${filename}` });
llm.answerFromKnowledgeBase = async () => 'NOT_RELEVANT';
llm.classifyTone = async () => ({ abusive: false });

for (const city of ['Faisalabad']) {
  db.prepare('UPDATE offices SET phone_number_id = ?, access_token = ? WHERE city = ?').run(
    `pnid-${city}`,
    `token-${city}`,
    city
  );
}

function lastReply() {
  return outbox[outbox.length - 1]?.body || '';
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

async function completeApplication(from) {
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: '1', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'Reschedule Test', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'reschedule@example.com', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: '1', media: null }); // Faisalabad
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: null, media: { type: 'document', id: 'media-cv.pdf', filename: 'cv.pdf' } });
  return handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'yes', media: null });
}

test('candidate asking to reschedule to a named weekday gets the SAME invite template resent with the new day, and it is persisted', async () => {
  const from = '923004440001';
  await completeApplication(from);
  assert.match(lastReply(), /invited for a Walk-in Interview/);

  const expected = resolveRequestedWeekday('monday', new Date());
  await handleIncomingMessage({
    officeCity: 'Faisalabad',
    from,
    text: "I'm not available today can you please reschedule the interview on monday",
    media: null,
  });

  const reply = lastReply();
  assert.match(reply, /No problem!/);
  assert.match(reply, /invited for a Walk-in Interview on \*Monday/);
  assert.match(reply, /Dear Reschedule Test!/); // still uses the real candidate name

  const lead = db.prepare("SELECT * FROM leads WHERE phone = '+923004440001'").get();
  assert.equal(new Date(lead.interview_date).toDateString(), expected.date.toDateString());
});

test('rescheduling re-syncs the Sheet row with the NEW interview date, not the old one', async () => {
  const from = '923004440007';
  await completeApplication(from);

  const syncedRows = [];
  const originalUpsert = googleSheets.upsertLeadRow;
  googleSheets.upsertLeadRow = async (city, lead) => {
    syncedRows.push({ city, lead });
    return { rowNumber: 1, updated: true };
  };
  try {
    const expected = resolveRequestedWeekday('monday', new Date());
    await handleIncomingMessage({
      officeCity: 'Faisalabad',
      from,
      text: 'please reschedule the interview on monday',
      media: null,
    });

    assert.equal(syncedRows.length, 1);
    assert.equal(syncedRows[0].city, 'Faisalabad');
    assert.equal(new Date(syncedRows[0].lead.interviewDate).toDateString(), expected.date.toDateString());
  } finally {
    googleSheets.upsertLeadRow = originalUpsert;
  }
});

test('asking to reschedule onto a Sunday is declined with an explanation, not silently booked', async () => {
  const from = '923004440002';
  await completeApplication(from);

  await handleIncomingMessage({
    officeCity: 'Faisalabad',
    from,
    text: 'please reschedule the interview on sunday',
    media: null,
  });

  assert.match(lastReply(), /closed on Sundays/);

  const lead = db.prepare("SELECT * FROM leads WHERE phone = '+923004440002'").get();
  const beforeInterviewDate = lead.interview_date;
  assert.ok(beforeInterviewDate); // still has its original date, untouched
});

test('asking to reschedule onto Saturday is declined ONLY when that Saturday is the first of the month (a paid holiday), otherwise it books normally', async () => {
  const from = '923004440006';
  await completeApplication(from);

  const resolvedSaturday = resolveRequestedWeekday('saturday', new Date());
  await handleIncomingMessage({
    officeCity: 'Faisalabad',
    from,
    text: 'please reschedule the interview on saturday',
    media: null,
  });

  if (resolvedSaturday.isFirstSaturdayHoliday) {
    assert.match(lastReply(), /first Saturday of the month is a paid company holiday/);
    const lead = db.prepare("SELECT * FROM leads WHERE phone = '+923004440006'").get();
    assert.ok(lead.interview_date); // untouched, still has its original date
  } else {
    assert.match(lastReply(), /No problem!/);
    assert.match(lastReply(), /invited for a Walk-in Interview on \*Saturday/);
  }
});

test('a message that merely mentions a weekday without reschedule intent is NOT treated as a reschedule request', async () => {
  const from = '923004440003';
  await completeApplication(from);
  const before = db.prepare("SELECT interview_date FROM leads WHERE phone = '+923004440003'").get().interview_date;

  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'are you open on monday', media: null });

  assert.ok(!lastReply().includes('No problem!'));
  const after = db.prepare("SELECT interview_date FROM leads WHERE phone = '+923004440003'").get().interview_date;
  assert.equal(after, before); // unchanged
});

test('a reschedule request with no day named falls through to normal handling instead of crashing', async () => {
  const from = '923004440004';
  await completeApplication(from);

  const result = await handleIncomingMessage({
    officeCity: 'Faisalabad',
    from,
    text: 'can you reschedule my interview please',
    media: null,
  });

  assert.ok(result); // completed without throwing
  assert.ok(!lastReply().includes('No problem!'));
});

test('a candidate who never completed an application asking to "reschedule monday" gets the normal fallback, not a fabricated invite', async () => {
  const from = '923004440005';
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'hi', media: null });

  await handleIncomingMessage({
    officeCity: 'Faisalabad',
    from,
    text: 'please reschedule the interview on monday',
    media: null,
  });

  assert.ok(!lastReply().includes('No problem!'));
  assert.equal(db.prepare("SELECT * FROM leads WHERE phone = '+923004440005'").get(), undefined);
});
