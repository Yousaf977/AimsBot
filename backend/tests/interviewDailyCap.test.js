// The 80-interviews-per-office-per-day cap (conversation/flowEngine.js
// MAX_INTERVIEWS_PER_OFFICE_PER_DAY) - and a real live bug found in how it
// was enforced: resolveNextAvailableInterviewDate's count-check happened
// synchronously, but the local DB row that count reads from was only
// written AFTER a slow `await googleSheets.upsertLeadRow(...)` network
// call. While that call was in flight, other candidates' messages got
// processed concurrently by the event loop, each doing their own count
// check against the still-stale local DB - so a burst of simultaneous
// applicants (an ad campaign driving many candidates to confirm around the
// same moment) could all pass the check before any of them had actually
// written their row, overbooking one day well past the cap (a real
// 130-booked/80-cap day was observed, with another day left underfilled at
// 50). The fix moves the local reservation write to happen synchronously,
// with no await in between - this file proves the cap now holds even under
// real concurrent confirmations, not just sequential ones.

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-dailycap-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;
process.env.GROQ_API_KEY = '';

const { db } = require('../src/db');
const whatsapp = require('../src/services/whatsapp');
const googleSheets = require('../src/services/googleSheets');
const googleDrive = require('../src/services/googleDrive');
const llm = require('../src/services/llm');
const leadsService = require('../src/services/leads');
const { handleIncomingMessage } = require('../src/conversation/flowEngine');
const { nextInterviewDate } = require('../src/utils/dates');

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

test.after(() => {
  try {
    fs.unlinkSync(tmpDbPath);
    fs.unlinkSync(`${tmpDbPath}-wal`);
    fs.unlinkSync(`${tmpDbPath}-shm`);
  } catch {
    /* best effort cleanup */
  }
});

function lastReply() {
  return outbox[outbox.length - 1]?.body || '';
}

async function completeApplication(from, name) {
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: '1', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: name, media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: `${name.replace(/\s/g, '')}@example.com`, media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: '1', media: null }); // Faisalabad
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: null, media: { type: 'document', id: 'media-cv.pdf', filename: 'cv.pdf' } });
  return handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'yes', media: null });
}

// Seeds N already-scheduled leads directly into the DB for the given day -
// bypassing the full chat flow (which would be needlessly slow for 79 fake
// candidates) since only the COUNT matters for these tests, not each row's
// individual history. `seedTag` keeps each test's seed phones unique - the
// whole file shares one DB, so re-seeding "+92300SEED0" etc in a later test
// would collide with an earlier test's still-present rows.
let seedCounter = 0;
function seedExistingBookings(city, dateMs, count) {
  const tag = seedCounter++;
  const now = Date.now();
  const insert = db.prepare(
    `INSERT INTO leads (phone, channel, name, living_city, interview_date, created_at, updated_at)
     VALUES (?, 'whatsapp', 'Seed', ?, ?, ?, ?)`
  );
  for (let i = 0; i < count; i++) {
    insert.run(`+92300SEED${tag}N${i}`, city, dateMs, now, now);
  }
}

// Each test cares only about its own scenario's counts, not accumulated
// history from earlier tests in this file (all three share one DB and the
// same deterministic "next available day", since they all run close
// together in time) - start every test with a clean slate.
test.beforeEach(() => {
  db.prepare('DELETE FROM leads').run();
});

test('a day already at the 80-interview cap rolls a new candidate over to the next available day', async () => {
  const targetDate = nextInterviewDate(new Date());
  seedExistingBookings('Faisalabad', targetDate.getTime(), 80);

  googleSheets.upsertLeadRow = async () => ({ rowNumber: 1, updated: false });
  const result = await completeApplication('923005550101', 'Cap Test Candidate');
  assert.match(result.reply, /invited for a Walk-in Interview/);

  const lead = db.prepare("SELECT * FROM leads WHERE phone = '+923005550101'").get();
  assert.notEqual(
    new Date(lead.interview_date).toDateString(),
    targetDate.toDateString(),
    'a day already at the 80 cap must roll the candidate to a different day'
  );
});

test('a day at 79 (one under the cap) still accepts exactly one more candidate, reaching 80', async () => {
  const targetDate = nextInterviewDate(new Date());
  seedExistingBookings('Faisalabad', targetDate.getTime(), 79);

  googleSheets.upsertLeadRow = async () => ({ rowNumber: 1, updated: false });
  const result = await completeApplication('923005550102', 'Boundary Test Candidate');
  assert.match(result.reply, /invited for a Walk-in Interview/);

  const lead = db.prepare("SELECT * FROM leads WHERE phone = '+923005550102'").get();
  assert.equal(new Date(lead.interview_date).toDateString(), targetDate.toDateString(), 'the 80th slot should still be this day');
  assert.equal(leadsService.countInterviewsOnDate('Faisalabad', targetDate.getTime()), 80);
});

// Walks a candidate up to (but not through) the final "yes" confirmation -
// everything before that is irrelevant to the race and, left sequential,
// would otherwise dilute the timing enough that the two candidates' "yes"
// messages don't actually land close together (verified: an earlier version
// of this test raced the FULL apply flow for both candidates via
// Promise.all and it passed even with the fix disabled, because the six
// earlier steps desynchronized them well before either reached the
// cap-check). Isolating the race to just the "yes" step is what actually
// reproduces the bug.
async function bringToConfirmStage(from, name) {
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: '1', media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: name, media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: `${name.replace(/\s/g, '')}@example.com`, media: null });
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: '1', media: null }); // Faisalabad
  await handleIncomingMessage({ officeCity: 'Faisalabad', from, text: null, media: { type: 'document', id: 'media-cv.pdf', filename: 'cv.pdf' } });
}

test('REGRESSION: two candidates confirming CONCURRENTLY at 79/80 never both land on the same day past the cap, even with a slow Sheets call', async () => {
  const targetDate = nextInterviewDate(new Date());
  seedExistingBookings('Faisalabad', targetDate.getTime(), 79);

  // Get BOTH candidates sitting at APPLY_CONFIRM first (sequential - none of
  // this is race-sensitive), THEN race only their "yes" messages, which is
  // where resolveNextAvailableInterviewDate + the Sheets call actually live.
  await bringToConfirmStage('923005550201', 'Concurrent Candidate A');
  await bringToConfirmStage('923005550202', 'Concurrent Candidate B');

  // Simulates real network latency on the Google Sheets call - this is
  // exactly the async gap that let the original bug race past the cap.
  googleSheets.upsertLeadRow = async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
    return { rowNumber: 1, updated: false };
  };

  const [resultA, resultB] = await Promise.all([
    handleIncomingMessage({ officeCity: 'Faisalabad', from: '923005550201', text: 'yes', media: null }).catch((e) => e),
    handleIncomingMessage({ officeCity: 'Faisalabad', from: '923005550202', text: 'yes', media: null }).catch((e) => e),
  ]);
  assert.ok(!(resultA instanceof Error), `Candidate A must not throw: ${resultA?.message}`);
  assert.ok(!(resultB instanceof Error), `Candidate B must not throw: ${resultB?.message}`);

  const leadA = db.prepare("SELECT * FROM leads WHERE phone = '+923005550201'").get();
  const leadB = db.prepare("SELECT * FROM leads WHERE phone = '+923005550202'").get();
  const sameDayCount = leadsService.countInterviewsOnDate('Faisalabad', targetDate.getTime());

  assert.ok(sameDayCount <= 80, `the target day must never exceed the 80 cap - got ${sameDayCount}`);

  const aOnTargetDay = new Date(leadA.interview_date).toDateString() === targetDate.toDateString();
  const bOnTargetDay = new Date(leadB.interview_date).toDateString() === targetDate.toDateString();
  assert.ok(
    !(aOnTargetDay && bOnTargetDay),
    'both concurrent candidates landing on the already-79-booked day would push it to 81, over the cap - exactly the reported bug'
  );
});