// The Interview Confirmation Voice Agent's aimsbot-side "brain"
// (services/voiceCalls.js + routes/voiceCalls.js) - decides who's due for
// an outbound confirmation call, enforces the 12PM-10PM calling window, the
// +1hr retry timer, and the 3-attempt cap before flagging a lead for human
// follow-up, and bridges each call's result into the existing
// recruitment-pipeline dropdown (services/leads.js OUTCOME_LABELS).
//
// This whole module is deliberately self-contained (its own table,
// voice_call_state, not new columns on `leads`) per explicit instruction to
// keep it fully separate from the existing recruitment bot - these tests
// confirm that separation actually holds: `leads` itself is never written
// to directly by this module, only read from and bridged into via
// leads.js's own public setInterviewOutcome() function.

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-voicecalls-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;
process.env.GROQ_API_KEY = '';
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'admin-pw-for-voicecalls-test';

const { db } = require('../src/db');
const googleSheets = require('../src/services/googleSheets');
const voiceCalls = require('../src/services/voiceCalls');

googleSheets.upsertLeadRow = async () => ({ rowNumber: 1, updated: true });

test.after(() => {
  try {
    fs.unlinkSync(tmpDbPath);
    fs.unlinkSync(`${tmpDbPath}-wal`);
    fs.unlinkSync(`${tmpDbPath}-shm`);
  } catch {
    /* best effort cleanup */
  }
});

// Sequential, not random - 80+ random 5-digit suffixes in one test collided
// on leads(phone, living_city) every few runs (a flaky UNIQUE failure).
let phoneSeq = 0;

function insertLead(overrides = {}) {
  const now = Date.now();
  const info = db
    .prepare(
      `INSERT INTO leads (phone, channel, name, living_city, source_office, job_applied_for, interview_date, created_at, updated_at)
       VALUES (?, 'whatsapp', ?, 'Faisalabad', 'Faisalabad', 'Business Sales Executive', ?, ?, ?)`
    )
    .run(
      overrides.phone || `+9230099${String(++phoneSeq).padStart(5, '0')}`,
      overrides.name || 'Test Candidate',
      overrides.interviewDate ?? now + 24 * 60 * 60 * 1000,
      now,
      now
    );
  return info.lastInsertRowid;
}

function getLead(id) {
  return db.prepare('SELECT * FROM leads WHERE id = ?').get(id);
}

function getCallState(id) {
  return db.prepare('SELECT * FROM voice_call_state WHERE lead_id = ?').get(id);
}

// A fixed instant that's comfortably inside the calling window (2 PM
// Karachi = 09:00 UTC) and one comfortably outside it (2 AM Karachi =
// 21:00 UTC the previous day) - used throughout instead of relying on
// whatever time the test happens to actually run at.
const INSIDE_WINDOW = new Date('2026-08-20T09:00:00.000Z'); // 14:00 PKT
const OUTSIDE_WINDOW = new Date('2026-08-20T21:00:00.000Z'); // 02:00 PKT (next day)
const JUST_BEFORE_CLOSE = new Date('2026-08-20T16:45:00.000Z'); // 21:45 PKT

test('isWithinCallingWindow: true at 2 PM Karachi, false at 2 AM Karachi', () => {
  assert.equal(voiceCalls.isWithinCallingWindow(INSIDE_WINDOW), true);
  assert.equal(voiceCalls.isWithinCallingWindow(OUTSIDE_WINDOW), false);
});

test('isWithinCallingWindow: boundary is [12:00, 22:00) - noon is in, 10 PM exactly is not', () => {
  const noon = new Date('2026-08-20T07:00:00.000Z'); // 12:00 PKT
  const tenPm = new Date('2026-08-20T17:00:00.000Z'); // 22:00 PKT
  assert.equal(voiceCalls.isWithinCallingWindow(noon), true);
  assert.equal(voiceCalls.isWithinCallingWindow(tenPm), false);
});

test('computeNextRetryAt: +1 hour when that stays inside the window', () => {
  const next = voiceCalls.computeNextRetryAt(INSIDE_WINDOW.getTime());
  assert.equal(next, INSIDE_WINDOW.getTime() + 60 * 60 * 1000);
  assert.equal(voiceCalls.isWithinCallingWindow(new Date(next)), true);
});

test('computeNextRetryAt: rolls to tomorrow at 12 PM Karachi when +1 hour would land outside the window', () => {
  const next = voiceCalls.computeNextRetryAt(JUST_BEFORE_CLOSE.getTime());
  const nextDate = new Date(next);
  assert.equal(voiceCalls.isWithinCallingWindow(nextDate), true, 'the rescheduled retry must itself be inside the window');
  // Should be the NEXT calendar day at noon Karachi (07:00 UTC), not later today.
  assert.equal(nextDate.toISOString(), '2026-08-21T07:00:00.000Z');
});

test('getDueCandidates returns [] outright when called outside the calling window, even if candidates are otherwise due', () => {
  insertLead();
  const due = voiceCalls.getDueCandidates({ now: OUTSIDE_WINDOW });
  assert.deepEqual(due, []);
});

test('getDueCandidates returns a freshly-scheduled candidate (never called yet, no voice_call_state row at all)', () => {
  const id = insertLead({ name: 'Fresh Candidate' });
  assert.equal(getCallState(id), undefined, 'sanity check: no state row exists yet for a never-called lead');
  const due = voiceCalls.getDueCandidates({ now: INSIDE_WINDOW });
  assert.ok(due.some((c) => c.candidate_id === String(id)));
});

test('getDueCandidates excludes a lead whose interview_date has already passed', () => {
  const id = insertLead({ name: 'Past Interview', interviewDate: INSIDE_WINDOW.getTime() - 30 * 24 * 60 * 60 * 1000 }); // relative to the test's own clock, not the real current date
  const due = voiceCalls.getDueCandidates({ now: INSIDE_WINDOW });
  assert.ok(!due.some((c) => c.candidate_id === String(id)));
});

test('getDueCandidates excludes a lead whose next retry time is still in the future', async () => {
  const id = insertLead({ name: 'Not Yet Due' });
  await voiceCalls.recordCallOutcome(id, { outcome: 'NOT_RESPONDING', now: INSIDE_WINDOW.getTime() });
  const due = voiceCalls.getDueCandidates({ now: INSIDE_WINDOW }); // same instant - retry is 1hr in the future
  assert.ok(!due.some((c) => c.candidate_id === String(id)));
});

test('recordCallOutcome(CONFIRMED): terminal, no retry, bridges to "called_1st" in interview_outcome, never flagged for human, and does NOT write raw call state onto `leads` itself', async () => {
  const id = insertLead({ name: 'Confirms Attendance' });
  const result = await voiceCalls.recordCallOutcome(id, { outcome: 'CONFIRMED', notes: 'Will attend as scheduled.' });
  assert.equal(result.nextAttemptAt, null);
  assert.equal(result.flaggedForHuman, false);

  const state = getCallState(id);
  assert.equal(state.call_outcome, 'CONFIRMED');
  assert.equal(state.call_attempts, 1);
  assert.equal(state.call_flagged_for_human, 0);

  const lead = getLead(id);
  assert.deepEqual(JSON.parse(lead.interview_outcome), ['called_1st']);
  assert.equal('call_outcome' in lead, false, '`leads` itself must never gain a call_outcome column - that state lives only in voice_call_state');
});

test('recordCallOutcome(NOT_INTERESTED): terminal, bridges to "not_interested"', async () => {
  const id = insertLead({ name: 'Declines' });
  await voiceCalls.recordCallOutcome(id, { outcome: 'NOT_INTERESTED', notes: 'No longer interested.' });
  assert.deepEqual(JSON.parse(getLead(id).interview_outcome), ['not_interested']);
  assert.equal(getCallState(id).call_next_attempt_at, null);
});

test('recordCallOutcome(RESCHEDULE_REQUESTED): auto-books the next available slot under the 80/day cap, re-syncs interview_date, bridges to "rescheduled", never flagged for human, never auto-retried', async () => {
  const id = insertLead({ name: 'Wants Reschedule' });
  const before = getLead(id).interview_date;
  const result = await voiceCalls.recordCallOutcome(id, { outcome: 'RESCHEDULE_REQUESTED', notes: 'Asked to reschedule.' });

  assert.equal(result.flaggedForHuman, false, 'rescheduling is now fully automatic, not a human hand-off');
  assert.ok(result.rescheduledTo, 'must report back the new date/time so the voice agent can read it to the candidate');
  assert.ok(result.rescheduledTo.interview_date);
  assert.ok(result.rescheduledTo.interview_time);

  const lead = getLead(id);
  assert.deepEqual(JSON.parse(lead.interview_outcome), ['rescheduled']);
  assert.notEqual(lead.interview_date, before, 'interview_date on the lead itself must actually change, not just be reported back');

  const state = getCallState(id);
  assert.equal(state.call_next_attempt_at, null);
  assert.equal(state.call_flagged_for_human, 0);
});

// Mirrors resolveRequestedWeekday's own "next occurrence of this weekday
// strictly after now" logic, purely so these tests can compute an expected
// date without duplicating recordCallOutcome's internals or hardcoding a
// date that would go stale. WEEKDAY_NAMES index: Sun=0...Sat=6.
function nextWeekday(dayIndex, fromDate = new Date()) {
  const target = new Date(fromDate);
  target.setHours(0, 0, 0, 0);
  do {
    target.setDate(target.getDate() + 1);
  } while (target.getDay() !== dayIndex);
  return target;
}

test('recordCallOutcome(RESCHEDULE_REQUESTED) with a confirmed requestedDateTime books that exact day/time, not just the next available slot', async () => {
  const id = insertLead({ name: 'Confirmed A Specific Slot' });
  // Pick whichever weekday is a few days out and not a first-Saturday
  // holiday, so this test doesn't need to special-case that - computed
  // structurally rather than assumed.
  let dayIndex = 3; // Wednesday
  let expected = nextWeekday(dayIndex);
  if (expected.getDay() === 6 && expected.getDate() <= 7) {
    dayIndex = 4; // first-Saturday edge case - shift to Thursday instead
    expected = nextWeekday(dayIndex);
  }
  const weekdayName = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][dayIndex];

  const result = await voiceCalls.recordCallOutcome(id, {
    outcome: 'RESCHEDULE_REQUESTED',
    requestedDateTime: `${weekdayName} 6:00 PM`,
  });

  const lead = getLead(id);
  const booked = new Date(lead.interview_date);
  assert.equal(booked.getDay(), dayIndex, 'must book the SAME weekday the candidate confirmed, not just any next-available day');
  assert.equal(booked.getHours(), 18, 'must use the confirmed time (6:00 PM = 18:00), not a default/current time');
  assert.equal(booked.toDateString(), expected.toDateString());
  assert.ok(result.rescheduledTo.interview_time.includes('6:00'));
});

test('recordCallOutcome(RESCHEDULE_REQUESTED) with requestedDateTime falls back to auto-assign when the day is unparseable/office-closed (e.g. Sunday)', async () => {
  const id = insertLead({ name: 'Confirmed An Invalid Day' });
  const result = await voiceCalls.recordCallOutcome(id, {
    outcome: 'RESCHEDULE_REQUESTED',
    requestedDateTime: 'Sunday 6:00 PM',
  });
  const booked = new Date(getLead(id).interview_date);
  assert.notEqual(booked.getDay(), 0, 'Sunday is never a valid interview day - must fall back to the safe auto-assigned slot instead of silently booking a closed day');
  assert.ok(result.rescheduledTo);
});

test('recordCallOutcome(RESCHEDULE_REQUESTED) with requestedDateTime still respects the 80/office/day cap - rolls to the next day at the same confirmed time', async () => {
  const dayIndex = 2; // Tuesday
  const targetDay = nextWeekday(dayIndex);
  for (let i = 0; i < 80; i++) {
    insertLead({ interviewDate: new Date(targetDay).setHours(18, i, 0, 0) });
  }

  const id = insertLead({ name: 'Confirmed Onto A Full Day' });
  const result = await voiceCalls.recordCallOutcome(id, { outcome: 'RESCHEDULE_REQUESTED', requestedDateTime: 'Tuesday 6:00 PM' });
  const booked = new Date(getLead(id).interview_date);
  assert.notEqual(booked.toDateString(), targetDay.toDateString(), 'must roll past the already-full confirmed day, not overbook it');
  assert.equal(booked.getHours(), 18, 'must preserve the confirmed TIME even after rolling to a different day');
  assert.ok(result.rescheduledTo);
});

test('recordCallOutcome(RESCHEDULE_REQUESTED) respects the 80/office/day cap - a full day rolls the candidate to the next day, same as a fresh application', async () => {
  const dayStart = new Date();
  dayStart.setDate(dayStart.getDate() + 10);
  dayStart.setHours(9, 0, 0, 0);
  for (let i = 0; i < 80; i++) {
    insertLead({ interviewDate: dayStart.getTime() + i * 60000 });
  }

  const id = insertLead({ name: 'Rescheduled Onto A Full Day' });
  const result = await voiceCalls.recordCallOutcome(id, { outcome: 'RESCHEDULE_REQUESTED' });
  const newDate = new Date(getLead(id).interview_date);
  assert.notEqual(newDate.toDateString(), dayStart.toDateString(), 'must roll past the already-full day, not overbook it');
  assert.ok(result.rescheduledTo);
});

test('recordCallOutcome(NOT_RESPONDING): schedules a retry ~1 hour later', async () => {
  const id = insertLead({ name: 'No Answer' });
  const result = await voiceCalls.recordCallOutcome(id, { outcome: 'NOT_RESPONDING', now: INSIDE_WINDOW.getTime() });
  assert.equal(result.nextAttemptAt, INSIDE_WINDOW.getTime() + 60 * 60 * 1000);
  assert.equal(result.flaggedForHuman, false);
  assert.equal(getCallState(id).call_attempts, 1);
});

test('recordCallOutcome: the 3rd consecutive non-terminal outcome flags for human follow-up instead of scheduling a 4th attempt', async () => {
  const id = insertLead({ name: 'Exhausts Retries' });
  await voiceCalls.recordCallOutcome(id, { outcome: 'NOT_RESPONDING', now: INSIDE_WINDOW.getTime() });
  await voiceCalls.recordCallOutcome(id, { outcome: 'NOT_RESPONDING', now: INSIDE_WINDOW.getTime() });
  const third = await voiceCalls.recordCallOutcome(id, { outcome: 'NOT_RESPONDING', now: INSIDE_WINDOW.getTime() });

  assert.equal(third.flaggedForHuman, true);
  assert.equal(third.nextAttemptAt, null);

  const state = getCallState(id);
  assert.equal(state.call_attempts, voiceCalls.MAX_CALL_ATTEMPTS);
  assert.equal(state.call_flagged_for_human, 1);
});

test('a lead flagged for human follow-up never appears in getDueCandidates again', async () => {
  const id = insertLead({ name: 'Flagged Lead' });
  await voiceCalls.recordCallOutcome(id, { outcome: 'NOT_RESPONDING', now: INSIDE_WINDOW.getTime() });
  await voiceCalls.recordCallOutcome(id, { outcome: 'NOT_RESPONDING', now: INSIDE_WINDOW.getTime() });
  await voiceCalls.recordCallOutcome(id, { outcome: 'NOT_RESPONDING', now: INSIDE_WINDOW.getTime() });
  assert.equal(getCallState(id).call_flagged_for_human, 1);

  const due = voiceCalls.getDueCandidates({ now: INSIDE_WINDOW });
  assert.ok(!due.some((c) => c.candidate_id === String(id)));
});

test('recordCallOutcome rejects an unknown outcome value with a clear error, not a silent no-op', async () => {
  const id = insertLead();
  await assert.rejects(() => voiceCalls.recordCallOutcome(id, { outcome: 'MAYBE_LATER' }), /outcome must be one of/);
});

test('recordCallOutcome throws for a nonexistent lead id', async () => {
  await assert.rejects(() => voiceCalls.recordCallOutcome(999999, { outcome: 'CONFIRMED' }), /Lead not found/);
});

// --- HTTP integration: routes/voiceCalls.js ---

const express = require('express');
const voiceCallsRouter = require('../src/routes/voiceCalls');

const app = express();
app.use(express.json());
app.use('/api/voice-calls', voiceCallsRouter);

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

function realKey() {
  return voiceCalls.getOrCreateVoiceAgentApiKey();
}

test('GET /due requires a valid X-Voice-Agent-Key', async () => {
  const noKey = await fetch(`${baseUrl}/api/voice-calls/due`);
  assert.equal(noKey.status, 401);

  const wrongKey = await fetch(`${baseUrl}/api/voice-calls/due`, { headers: { 'X-Voice-Agent-Key': 'totally-wrong' } });
  assert.equal(wrongKey.status, 401);

  const rightKey = await fetch(`${baseUrl}/api/voice-calls/due`, { headers: { 'X-Voice-Agent-Key': realKey() } });
  assert.equal(rightKey.status, 200);
  const body = await rightKey.json();
  assert.ok(Array.isArray(body.candidates));
});

test('POST /:candidateId/outcome requires the key too, and requires an outcome', async () => {
  const id = insertLead({ name: 'Route Test Candidate' });

  const noKey = await fetch(`${baseUrl}/api/voice-calls/${id}/outcome`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ outcome: 'CONFIRMED' }),
  });
  assert.equal(noKey.status, 401);

  const missingOutcome = await fetch(`${baseUrl}/api/voice-calls/${id}/outcome`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Voice-Agent-Key': realKey() },
    body: JSON.stringify({ notes: 'no outcome field' }),
  });
  assert.equal(missingOutcome.status, 400);

  const ok = await fetch(`${baseUrl}/api/voice-calls/${id}/outcome`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Voice-Agent-Key': realKey() },
    body: JSON.stringify({ outcome: 'CONFIRMED', notes: 'Confirmed via route test.' }),
  });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.ok, true);
});

test('POST /:candidateId/outcome returns 404 for a nonexistent lead', async () => {
  const res = await fetch(`${baseUrl}/api/voice-calls/999999/outcome`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Voice-Agent-Key': realKey() },
    body: JSON.stringify({ outcome: 'CONFIRMED' }),
  });
  assert.equal(res.status, 404);
});

// --- Candidate lookup + open interview days (used by the Pipecat HR voice agent) ---

test('getCandidate returns name, city, role and the current interview, and null fields when none is booked', () => {
  const booked = insertLead({ name: 'Lookup Booked', interviewDate: new Date(2027, 2, 4, 18, 0).getTime() });
  const c = voiceCalls.getCandidate(booked);
  assert.equal(c.name, 'Lookup Booked');
  assert.equal(c.city, 'Faisalabad');
  assert.equal(c.role, 'Business Sales Executive');
  assert.match(c.interview_date, /Thursday, March 4/);
  assert.equal(c.interview_time, '6:00 PM');

  const unbooked = insertLead({ name: 'Lookup Unbooked' });
  db.prepare('UPDATE leads SET interview_date = NULL WHERE id = ?').run(unbooked);
  const u = voiceCalls.getCandidate(unbooked);
  assert.equal(u.interview_date, null);
  assert.equal(u.interview_time, null);

  assert.equal(voiceCalls.getCandidate(999999), null);
});

test('getOpenInterviewDays skips Sunday, the first Saturday and a full day, and returns the office walk-in window', () => {
  for (let i = 0; i < 80; i++) insertLead({ interviewDate: new Date(2027, 2, 5, 17, 0).getTime() });
  const result = voiceCalls.getOpenInterviewDays('Faisalabad', { days: 3, now: new Date(2027, 2, 4, 10, 0) });
  assert.deepEqual(result.days.map((d) => d.date), ['2027-03-04', '2027-03-08', '2027-03-09']);
  assert.ok(result.days[0].remaining <= 80 && result.days[0].remaining > 0);
  assert.match(result.days[1].label, /Monday, March 8/);
  assert.ok(result.interviewWindow.length > 0);
  assert.throws(() => voiceCalls.getOpenInterviewDays('Atlantis'), /Unknown office/);
});

test('GET /candidates/:id and GET /slots need the key, 404 an unknown lead and 400 a missing city', async () => {
  const id = insertLead({ name: 'Route Lookup' });
  assert.equal((await fetch(`${baseUrl}/api/voice-calls/candidates/${id}`)).status, 401);
  const ok = await fetch(`${baseUrl}/api/voice-calls/candidates/${id}`, { headers: { 'X-Voice-Agent-Key': realKey() } });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).candidate.name, 'Route Lookup');
  const missing = await fetch(`${baseUrl}/api/voice-calls/candidates/999999`, { headers: { 'X-Voice-Agent-Key': realKey() } });
  assert.equal(missing.status, 404);

  assert.equal((await fetch(`${baseUrl}/api/voice-calls/slots?city=Faisalabad`)).status, 401);
  const noCity = await fetch(`${baseUrl}/api/voice-calls/slots`, { headers: { 'X-Voice-Agent-Key': realKey() } });
  assert.equal(noCity.status, 400);
  const slots = await fetch(`${baseUrl}/api/voice-calls/slots?city=Faisalabad&days=2`, { headers: { 'X-Voice-Agent-Key': realKey() } });
  assert.equal(slots.status, 200);
  assert.equal((await slots.json()).days.length, 2);
});
