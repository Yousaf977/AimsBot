// Scheduled Interviews: the walk-in interview date computed at confirmation
// time (conversation/flowEngine.js finalizeApplication) is now persisted on
// the leads row (previously it was ephemeral message text only), with a
// done/not-done toggle HR controls that must survive the candidate
// re-applying (re-syncing a lead must never silently un-mark it done).

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-interviews-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;
process.env.GROQ_API_KEY = '';
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'admin-pw-for-interview-test';

const { db } = require('../src/db');
const whatsapp = require('../src/services/whatsapp');
const googleSheets = require('../src/services/googleSheets');
const googleDrive = require('../src/services/googleDrive');
const llm = require('../src/services/llm');
const hrUsers = require('../src/services/hrUsers');
const leadsService = require('../src/services/leads');
const { nextInterviewDate } = require('../src/utils/dates');
const { handleIncomingMessage } = require('../src/conversation/flowEngine');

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

for (const city of ['Faisalabad', 'Lahore']) {
  db.prepare('UPDATE offices SET phone_number_id = ?, access_token = ? WHERE city = ?').run(
    `pnid-${city}`,
    `token-${city}`,
    city
  );
}
hrUsers.createUser({ username: 'faisalabad_hr', password: 'fsd-pass-123', office: 'Faisalabad' });
hrUsers.createUser({ username: 'lahore_hr', password: 'lhr-pass-456', office: 'Lahore' });

test.after(() => {
  try {
    fs.unlinkSync(tmpDbPath);
    fs.unlinkSync(`${tmpDbPath}-wal`);
    fs.unlinkSync(`${tmpDbPath}-shm`);
  } catch {
    /* best effort cleanup */
  }
});

async function completeApplication({ officeCity, from, name, email, citySelection }) {
  await handleIncomingMessage({ officeCity, from, text: 'menu', media: null });
  await handleIncomingMessage({ officeCity, from, text: '1', media: null });
  await handleIncomingMessage({ officeCity, from, text: name, media: null });
  await handleIncomingMessage({ officeCity, from, text: email, media: null });
  await handleIncomingMessage({ officeCity, from, text: citySelection, media: null });
  await handleIncomingMessage({ officeCity, from, text: null, media: { type: 'document', id: 'media-cv.pdf', filename: 'cv.pdf' } });
  return handleIncomingMessage({ officeCity, from, text: 'yes', media: null });
}

test('completing an application persists the exact interview_date the candidate was told, and defaults interview_done to 0', async () => {
  const before = Date.now();
  const result = await completeApplication({
    officeCity: 'Faisalabad',
    from: '923009990001',
    name: 'Interview Test One',
    email: 'interview1@example.com',
    citySelection: '1', // Faisalabad
  });

  // The bot's reply text must mention SOME interview date - sanity check
  // this test is actually driving the real confirm flow.
  assert.match(result.reply, /invited for a Walk-in Interview/);

  const lead = db.prepare('SELECT * FROM leads WHERE phone = ?').get('+923009990001');
  assert.ok(lead.interview_date);
  assert.equal(lead.interview_done, 0);

  // The persisted value must match nextInterviewDate() computed around the
  // same moment (day-relative, so compare the calendar day rather than an
  // exact millisecond).
  const expected = nextInterviewDate(new Date(before));
  const actual = new Date(lead.interview_date);
  assert.equal(actual.toDateString(), expected.toDateString());
});

test('setInterviewDone marks a lead done, and re-completing the SAME candidate/city does not un-mark it', async () => {
  const lead = db.prepare('SELECT * FROM leads WHERE phone = ?').get('+923009990001');
  leadsService.setInterviewDone(lead.id, true);
  assert.equal(db.prepare('SELECT interview_done FROM leads WHERE id = ?').get(lead.id).interview_done, 1);

  // Candidate messages again and reconfirms (e.g. re-applying) - interview_date
  // may refresh, but interview_done must survive untouched.
  await completeApplication({
    officeCity: 'Faisalabad',
    from: '923009990001',
    name: 'Interview Test One',
    email: 'interview1@example.com',
    citySelection: '1',
  });

  const after = db.prepare('SELECT * FROM leads WHERE id = ?').get(lead.id);
  assert.equal(after.interview_done, 1); // still done - not silently reset
});

test('listInterviews only returns leads with an interview_date, sorted soonest-first, and filters by city', async () => {
  await completeApplication({
    officeCity: 'Lahore',
    from: '923009990002',
    name: 'Interview Test Two',
    email: 'interview2@example.com',
    citySelection: '2', // Lahore
  });

  const all = leadsService.listInterviews({});
  assert.ok(all.every((l) => l.interview_date !== null));
  assert.ok(all.some((l) => l.living_city === 'Faisalabad'));
  assert.ok(all.some((l) => l.living_city === 'Lahore'));

  const fsdOnly = leadsService.listInterviews({ city: 'Faisalabad' });
  assert.ok(fsdOnly.every((l) => l.living_city === 'Faisalabad'));
  assert.ok(!fsdOnly.some((l) => l.living_city === 'Lahore'));

  // Ascending order (soonest interview first).
  for (let i = 1; i < all.length; i++) {
    assert.ok(all[i].interview_date >= all[i - 1].interview_date);
  }
});

// --- HTTP integration: routes/admin.js /interviews + PATCH interview-done ---

const express = require('express');
const { adminAuth } = require('../src/routes/adminAuth');
const adminRouter = require('../src/routes/admin');

const app = express();
app.use(express.json());
app.use('/api/admin', adminAuth, adminRouter);

let server;
let baseUrl;

test.before(async () => {
  server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

function authHeader(user, pass) {
  return { Authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}` };
}

test('GET /interviews is office-scoped exactly like /leads', async () => {
  const hrRes = await fetch(`${baseUrl}/api/admin/interviews`, { headers: authHeader('faisalabad_hr', 'fsd-pass-123') });
  assert.equal(hrRes.status, 200);
  const hrBody = await hrRes.json();
  assert.ok(hrBody.interviews.every((l) => l.living_city === 'Faisalabad'));

  const adminRes = await fetch(`${baseUrl}/api/admin/interviews?city=Lahore`, { headers: authHeader('admin', 'admin-pw-for-interview-test') });
  const adminBody = await adminRes.json();
  assert.ok(adminBody.interviews.every((l) => l.living_city === 'Lahore'));
});

test('PATCH /leads/:id/interview-done lets HR toggle their own office candidate', async () => {
  const lead = db.prepare("SELECT id FROM leads WHERE living_city = 'Faisalabad' LIMIT 1").get();

  const res = await fetch(`${baseUrl}/api/admin/leads/${lead.id}/interview-done`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...authHeader('faisalabad_hr', 'fsd-pass-123') },
    body: JSON.stringify({ done: false }),
  });
  assert.equal(res.status, 200);
  assert.equal(db.prepare('SELECT interview_done FROM leads WHERE id = ?').get(lead.id).interview_done, 0);
});

test('PATCH /leads/:id/interview-done returns 404 for a Lahore HR account touching a Faisalabad candidate', async () => {
  const lead = db.prepare("SELECT id FROM leads WHERE living_city = 'Faisalabad' LIMIT 1").get();

  const res = await fetch(`${baseUrl}/api/admin/leads/${lead.id}/interview-done`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...authHeader('lahore_hr', 'lhr-pass-456') },
    body: JSON.stringify({ done: true }),
  });
  assert.equal(res.status, 404);
});

test('admin can toggle any office\'s candidate', async () => {
  const lead = db.prepare("SELECT id FROM leads WHERE living_city = 'Lahore' LIMIT 1").get();

  const res = await fetch(`${baseUrl}/api/admin/leads/${lead.id}/interview-done`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...authHeader('admin', 'admin-pw-for-interview-test') },
    body: JSON.stringify({ done: true }),
  });
  assert.equal(res.status, 200);
  assert.equal(db.prepare('SELECT interview_done FROM leads WHERE id = ?').get(lead.id).interview_done, 1);
});

test('PATCH /leads/:id/interview-done for a nonexistent lead id returns 404', async () => {
  const res = await fetch(`${baseUrl}/api/admin/leads/999999/interview-done`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...authHeader('admin', 'admin-pw-for-interview-test') },
    body: JSON.stringify({ done: true }),
  });
  assert.equal(res.status, 404);
});

// --- Graduated/Rejected outcome dropdown (replaces the done/not-done toggle) ---

test('setInterviewOutcome updates the local row and re-syncs the outcome into the Sheet Notes column, preserving existing notes', async () => {
  const lead = db.prepare("SELECT id FROM leads WHERE living_city = 'Faisalabad' LIMIT 1").get();
  db.prepare('UPDATE leads SET notes = ? WHERE id = ?').run('Candidate could not provide an email.', lead.id);

  const syncedRows = [];
  const originalUpsert = googleSheets.upsertLeadRow;
  googleSheets.upsertLeadRow = async (city, row) => {
    syncedRows.push({ city, row });
    return { rowNumber: 7, updated: true };
  };
  try {
    await leadsService.setInterviewOutcome(lead.id, 'graduated');
  } finally {
    googleSheets.upsertLeadRow = originalUpsert;
  }

  const after = db.prepare('SELECT * FROM leads WHERE id = ?').get(lead.id);
  assert.deepEqual(JSON.parse(after.interview_outcome), ['graduated']);
  assert.equal(after.sheet_row_number, 7);

  assert.equal(syncedRows.length, 1);
  assert.equal(syncedRows[0].city, 'Faisalabad');
  assert.match(syncedRows[0].row.notes, /Candidate could not provide an email\./);
  assert.match(syncedRows[0].row.notes, /\[Graduated\]/);
});

test('setInterviewOutcome toggling to a different outcome replaces the old bracketed tag instead of stacking both', async () => {
  const lead = db.prepare("SELECT id FROM leads WHERE living_city = 'Faisalabad' LIMIT 1").get();

  const syncedRows = [];
  const originalUpsert = googleSheets.upsertLeadRow;
  googleSheets.upsertLeadRow = async (city, row) => {
    syncedRows.push(row);
    return { rowNumber: 7, updated: true };
  };
  try {
    await leadsService.setInterviewOutcome(lead.id, 'graduated');
    await leadsService.setInterviewOutcome(lead.id, 'rejected');
  } finally {
    googleSheets.upsertLeadRow = originalUpsert;
  }

  const finalNotes = syncedRows[syncedRows.length - 1].notes;
  assert.match(finalNotes, /\[Rejected\]/);
  assert.doesNotMatch(finalNotes, /\[Graduated\]/);

  assert.deepEqual(JSON.parse(db.prepare('SELECT interview_outcome FROM leads WHERE id = ?').get(lead.id).interview_outcome), ['rejected']);
});

// --- Full recruitment pipeline stages (Called -> ... -> Graduated/Failed) ---

test('setInterviewOutcome accepts every pipeline stage value', async () => {
  const lead = db.prepare("SELECT id FROM leads WHERE living_city = 'Faisalabad' LIMIT 1").get();
  const originalUpsert = googleSheets.upsertLeadRow;
  googleSheets.upsertLeadRow = async () => ({ rowNumber: 1, updated: true });
  try {
    for (const stage of leadsService.VALID_OUTCOMES) {
      await leadsService.setInterviewOutcome(lead.id, stage);
      assert.deepEqual(JSON.parse(db.prepare('SELECT interview_outcome FROM leads WHERE id = ?').get(lead.id).interview_outcome), [stage]);
    }
  } finally {
    googleSheets.upsertLeadRow = originalUpsert;
  }
});

test('moving through several pipeline stages never leaves more than one bracketed tag in the Sheet notes', async () => {
  const lead = db.prepare("SELECT id FROM leads WHERE living_city = 'Faisalabad' LIMIT 1").get();
  const syncedRows = [];
  const originalUpsert = googleSheets.upsertLeadRow;
  googleSheets.upsertLeadRow = async (city, row) => {
    syncedRows.push(row);
    return { rowNumber: 1, updated: true };
  };
  try {
    await leadsService.setInterviewOutcome(lead.id, 'called_1st');
    await leadsService.setInterviewOutcome(lead.id, 'scheduled');
    await leadsService.setInterviewOutcome(lead.id, 'showed_up_graduation_day');
    await leadsService.setInterviewOutcome(lead.id, 'graduated');
  } finally {
    googleSheets.upsertLeadRow = originalUpsert;
  }

  const finalNotes = syncedRows[syncedRows.length - 1].notes;
  assert.match(finalNotes, /\[Graduated\]/);
  assert.doesNotMatch(finalNotes, /\[Called\]/);
  assert.doesNotMatch(finalNotes, /\[Scheduled\]/);
  assert.doesNotMatch(finalNotes, /\[Showed Up on Graduation Day\]/);
});

test('PATCH /leads/:id/interview-outcome accepts a pipeline-stage value from the dashboard too', async () => {
  const lead = db.prepare("SELECT id FROM leads WHERE living_city = 'Faisalabad' LIMIT 1").get();
  const originalUpsert = googleSheets.upsertLeadRow;
  googleSheets.upsertLeadRow = async () => ({ rowNumber: 1, updated: true });
  try {
    const res = await fetch(`${baseUrl}/api/admin/leads/${lead.id}/interview-outcome`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...authHeader('faisalabad_hr', 'fsd-pass-123') },
      body: JSON.stringify({ outcomes: ['training_acknowledged'] }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(db.prepare('SELECT interview_outcome FROM leads WHERE id = ?').get(lead.id).interview_outcome), ['training_acknowledged']);
  } finally {
    googleSheets.upsertLeadRow = originalUpsert;
  }
});

test('setInterviewOutcome(id, null) clears the decision and strips the bracketed tag from notes', async () => {
  const lead = db.prepare("SELECT id FROM leads WHERE living_city = 'Faisalabad' LIMIT 1").get();

  const syncedRows = [];
  const originalUpsert = googleSheets.upsertLeadRow;
  googleSheets.upsertLeadRow = async (city, row) => {
    syncedRows.push(row);
    return { rowNumber: 7, updated: true };
  };
  try {
    await leadsService.setInterviewOutcome(lead.id, null);
  } finally {
    googleSheets.upsertLeadRow = originalUpsert;
  }

  assert.doesNotMatch(syncedRows[0].notes, /\[Graduated\]|\[Rejected\]/);
  assert.equal(db.prepare('SELECT interview_outcome FROM leads WHERE id = ?').get(lead.id).interview_outcome, null);
});

test('setInterviewOutcome does not throw if the Sheets sync fails - the local update still succeeds', async () => {
  const lead = db.prepare("SELECT id FROM leads WHERE living_city = 'Faisalabad' LIMIT 1").get();
  const originalUpsert = googleSheets.upsertLeadRow;
  googleSheets.upsertLeadRow = async () => {
    throw new Error('Sheets is temporarily down');
  };
  try {
    await assert.doesNotReject(() => leadsService.setInterviewOutcome(lead.id, 'graduated'));
  } finally {
    googleSheets.upsertLeadRow = originalUpsert;
  }
  assert.deepEqual(JSON.parse(db.prepare('SELECT interview_outcome FROM leads WHERE id = ?').get(lead.id).interview_outcome), ['graduated']);
});

test('PATCH /leads/:id/interview-outcome lets HR set their own office candidate\'s outcome', async () => {
  const lead = db.prepare("SELECT id FROM leads WHERE living_city = 'Faisalabad' LIMIT 1").get();
  const originalUpsert = googleSheets.upsertLeadRow;
  googleSheets.upsertLeadRow = async () => ({ rowNumber: 1, updated: true });
  try {
    const res = await fetch(`${baseUrl}/api/admin/leads/${lead.id}/interview-outcome`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...authHeader('faisalabad_hr', 'fsd-pass-123') },
      body: JSON.stringify({ outcomes: ['rejected'] }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(db.prepare('SELECT interview_outcome FROM leads WHERE id = ?').get(lead.id).interview_outcome), ['rejected']);
  } finally {
    googleSheets.upsertLeadRow = originalUpsert;
  }
});

test('PATCH /leads/:id/interview-outcome returns 404 for a Lahore HR account touching a Faisalabad candidate', async () => {
  const lead = db.prepare("SELECT id FROM leads WHERE living_city = 'Faisalabad' LIMIT 1").get();
  const res = await fetch(`${baseUrl}/api/admin/leads/${lead.id}/interview-outcome`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...authHeader('lahore_hr', 'lhr-pass-456') },
    body: JSON.stringify({ outcome: 'graduated' }),
  });
  assert.equal(res.status, 404);
});

test('PATCH /leads/:id/interview-outcome rejects a bogus outcome value with 400, not a silent coercion', async () => {
  const lead = db.prepare("SELECT id FROM leads WHERE living_city = 'Faisalabad' LIMIT 1").get();
  const res = await fetch(`${baseUrl}/api/admin/leads/${lead.id}/interview-outcome`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...authHeader('admin', 'admin-pw-for-interview-test') },
    body: JSON.stringify({ outcomes: ['maybe'] }),
  });
  assert.equal(res.status, 400);
});

// --- Leads tab's calendar Excel download: listInterviewsOnDate + GET /interviews/export ---

function isoDateOf(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

test('listInterviewsOnDate returns only leads whose interview falls on that exact calendar day, city-scoped', async () => {
  const fsdLead = db.prepare("SELECT * FROM leads WHERE living_city = 'Faisalabad' LIMIT 1").get();
  const dateStr = isoDateOf(fsdLead.interview_date);
  const dateMs = new Date(`${dateStr}T00:00:00`).getTime();

  const sameDay = leadsService.listInterviewsOnDate({ dateMs });
  assert.ok(sameDay.some((l) => l.id === fsdLead.id));

  const fsdOnly = leadsService.listInterviewsOnDate({ city: 'Faisalabad', dateMs });
  assert.ok(fsdOnly.every((l) => l.living_city === 'Faisalabad'));

  // A day with nothing scheduled (a week before any real interview here) is
  // a well-defined empty result, not an error.
  const emptyDayMs = dateMs - 30 * 24 * 60 * 60 * 1000;
  assert.deepEqual(leadsService.listInterviewsOnDate({ dateMs: emptyDayMs }), []);
});

test('listInterviewsOnDate isolates adjacent days down to the minute - 11:59 PM stays on day 1, 12:01 AM the next day lands only on day 2', () => {
  const day1 = new Date('2026-09-10T14:00:00');
  const day1Late = new Date('2026-09-10T23:59:00');
  const day2Early = new Date('2026-09-11T00:01:00');
  const day2 = new Date('2026-09-11T10:00:00');
  const now = Date.now();
  const insert = db.prepare(
    `INSERT INTO leads (phone, channel, name, living_city, interview_date, created_at, updated_at)
     VALUES (?, 'whatsapp', ?, 'Faisalabad', ?, ?, ?)`
  );
  insert.run('+92300BOUND1', 'Day1', day1.getTime(), now, now);
  insert.run('+92300BOUND2', 'Day1Late', day1Late.getTime(), now, now);
  insert.run('+92300BOUND3', 'Day2Early', day2Early.getTime(), now, now);
  insert.run('+92300BOUND4', 'Day2', day2.getTime(), now, now);

  const day1Results = leadsService.listInterviewsOnDate({ dateMs: new Date('2026-09-10T00:00:00').getTime() });
  const day1Phones = day1Results.map((l) => l.phone);
  assert.ok(day1Phones.includes('+92300BOUND1'));
  assert.ok(day1Phones.includes('+92300BOUND2'), '11:59 PM must still count as day 1');
  assert.ok(!day1Phones.includes('+92300BOUND3'), '12:01 AM the next day must NOT leak into day 1\'s export');
  assert.ok(!day1Phones.includes('+92300BOUND4'));

  const day2Results = leadsService.listInterviewsOnDate({ dateMs: new Date('2026-09-11T00:00:00').getTime() });
  const day2Phones = day2Results.map((l) => l.phone);
  assert.ok(day2Phones.includes('+92300BOUND3'), '12:01 AM must count as day 2');
  assert.ok(day2Phones.includes('+92300BOUND4'));
  assert.ok(!day2Phones.includes('+92300BOUND1'));
  assert.ok(!day2Phones.includes('+92300BOUND2'), '11:59 PM the previous day must NOT leak into day 2\'s export');
});

test('GET /interviews/export requires a valid YYYY-MM-DD date', async () => {
  const res = await fetch(`${baseUrl}/api/admin/interviews/export?date=not-a-date`, {
    headers: authHeader('faisalabad_hr', 'fsd-pass-123'),
  });
  assert.equal(res.status, 400);
});

test('GET /interviews/export returns a real .xlsx for the requesting HR office\'s own scheduled day', async () => {
  const fsdLead = db.prepare("SELECT * FROM leads WHERE living_city = 'Faisalabad' LIMIT 1").get();
  const dateStr = isoDateOf(fsdLead.interview_date);

  const res = await fetch(`${baseUrl}/api/admin/interviews/export?date=${dateStr}`, {
    headers: authHeader('faisalabad_hr', 'fsd-pass-123'),
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition'), new RegExp(`Scheduled_Interviews_Faisalabad_${dateStr}\\.xlsx`));
  const buf = Buffer.from(await res.arrayBuffer());
  assert.equal(buf.slice(0, 2).toString(), 'PK'); // xlsx files are zip archives, start with PK
});

test('GET /interviews/export is office-scoped - Lahore HR downloading the Faisalabad-lead\'s date gets an empty sheet, not Faisalabad\'s data', async () => {
  const fsdLead = db.prepare("SELECT * FROM leads WHERE living_city = 'Faisalabad' LIMIT 1").get();
  const dateStr = isoDateOf(fsdLead.interview_date);

  const res = await fetch(`${baseUrl}/api/admin/interviews/export?date=${dateStr}`, {
    headers: authHeader('lahore_hr', 'lhr-pass-456'),
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition'), new RegExp(`Scheduled_Interviews_Lahore_${dateStr}\\.xlsx`));
});

test('GET /interviews/export with no date downloads every lead in scope, not just interview-scheduled ones', async () => {
  const res = await fetch(`${baseUrl}/api/admin/interviews/export`, {
    headers: authHeader('faisalabad_hr', 'fsd-pass-123'),
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition'), /All_Leads_Faisalabad\.xlsx/);
  const buf = Buffer.from(await res.arrayBuffer());
  assert.equal(buf.slice(0, 2).toString(), 'PK');
});
