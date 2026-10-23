// DB-backed layer for the Tardy Points Policy - covers what
// tardyCalculator.test.js can't (it's pure/no-DB): idempotent upserts (a
// re-run must never double-count a day into the monthly total), office
// scoping (an office's employee_id space is NOT company-wide - see
// tardyService.js's grouping key comment), and the manual review flag.

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-tardyservice-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;
process.env.GROQ_API_KEY = '';

const { db } = require('../src/db');
const tardyService = require('../src/services/tardyService');

test.after(() => {
  try {
    fs.unlinkSync(tmpDbPath);
    fs.unlinkSync(`${tmpDbPath}-wal`);
    fs.unlinkSync(`${tmpDbPath}-shm`);
  } catch {
    /* best effort cleanup */
  }
});

test('upsertDailyRecord computes and stores points for a late arrival', () => {
  const result = tardyService.upsertDailyRecord('Faisalabad', {
    employeeId: 'E001',
    employeeName: 'Ali Khan',
    workDate: '2026-08-03',
    scheduledStartMinutes: 900, // 15:00
    actualPunchMinutes: 920, // 20 min late
  });
  assert.equal(result.points, 2); // 15-29 min bracket

  const row = db.prepare('SELECT * FROM tardy_daily_records WHERE office = ? AND employee_id = ? AND work_date = ?')
    .get('Faisalabad', 'E001', '2026-08-03');
  assert.equal(row.points, 2);
  assert.equal(row.minutes_late, 20);
  assert.equal(row.no_punch, 0);
});

test('re-running upsertDailyRecord for the SAME (office, employee, date) overwrites, never duplicates - proves idempotent sync', () => {
  tardyService.upsertDailyRecord('Faisalabad', {
    employeeId: 'E002', employeeName: 'Sana', workDate: '2026-08-04',
    scheduledStartMinutes: 900, actualPunchMinutes: 905, // 5 min late -> 1 pt
  });
  // Re-run the SAME day (e.g. a retried sync after a lock failure), this
  // time with corrected data reflecting a later, more accurate read.
  tardyService.upsertDailyRecord('Faisalabad', {
    employeeId: 'E002', employeeName: 'Sana', workDate: '2026-08-04',
    scheduledStartMinutes: 900, actualPunchMinutes: 930, // corrected to 30 min late -> 4 pts
  });

  const rows = db.prepare('SELECT * FROM tardy_daily_records WHERE office = ? AND employee_id = ? AND work_date = ?')
    .all('Faisalabad', 'E002', '2026-08-04');
  assert.equal(rows.length, 1, 'must be exactly one row, not two, for the same office/employee/date');
  assert.equal(rows[0].points, 4, 'must reflect the corrected value, not the stale original');
});

test('a missing punch is stored as no_punch=1 with 0 points, not guessed as on-time', () => {
  tardyService.upsertDailyRecord('Faisalabad', {
    employeeId: 'E003', employeeName: 'Bilal', workDate: '2026-08-05',
    scheduledStartMinutes: 900, actualPunchMinutes: null,
  });
  const row = db.prepare('SELECT * FROM tardy_daily_records WHERE office = ? AND employee_id = ?').get('Faisalabad', 'E003');
  assert.equal(row.no_punch, 1);
  assert.equal(row.points, 0);
});

test('getMonthlySummary aggregates a single employee\'s whole month correctly, including deduction/incentive', () => {
  const emp = 'E010';
  const days = [
    ['2026-08-01', 900, 900], // on time
    ['2026-08-02', 900, 910], // 10 min late -> 1
    ['2026-08-03', 900, 925], // 25 min late -> 2
    ['2026-08-04', 900, 940], // 40 min late -> 4
    ['2026-08-05', 900, 901], // 1 min late -> 1
  ];
  for (const [workDate, sched, actual] of days) {
    tardyService.upsertDailyRecord('Lahore', { employeeId: emp, employeeName: 'Zara', workDate, scheduledStartMinutes: sched, actualPunchMinutes: actual });
  }

  const summary = tardyService.getMonthlySummary('Lahore', '2026-08').find((s) => s.employeeId === emp);
  assert.ok(summary);
  assert.equal(summary.totalPoints, 8); // 0+1+2+4+1
  assert.equal(summary.lateInstances, 4);
  // lateDays now also carries auto-Absent working days (no thumb record) - count only the real punches here.
  const realLate = summary.lateDays.filter((d) => !d.synthesizedAbsent);
  assert.equal(realLate.length, 4, 'the on-time day must not appear in lateDays');
  assert.deepEqual(realLate[0], {
    workDate: '2026-08-02', minutesLate: 10, points: 1, scheduledStartTime: '3:00 PM', actualPunchTime: '3:10 PM',
    dailyOverridden: false, dailyOverrideReason: '', classification: null, noPunch: false,
  });
  assert.equal(realLate[realLate.length - 1].workDate, '2026-08-05', 'lateDays must be sorted by date');
  assert.equal(summary.deductionDays, 1); // 8-point threshold
  assert.equal(summary.deductionLabel, '1 day');
  assert.equal(summary.incentiveEligible, false); // 8 >= 7
});

test('getMonthlySummary is office-scoped: an employee_id in one office never leaks into another office\'s summary', () => {
  // Two DIFFERENT offices can legitimately reuse the same emp_pin - ZKBio
  // Time.Net's employee id space is local to each office's own TimeNet.db.
  tardyService.upsertDailyRecord('Faisalabad', { employeeId: 'E099', employeeName: 'Faisalabad Employee', workDate: '2026-08-10', scheduledStartMinutes: 900, actualPunchMinutes: 900 });
  tardyService.upsertDailyRecord('Islamabad', { employeeId: 'E099', employeeName: 'Islamabad Employee', workDate: '2026-08-10', scheduledStartMinutes: 885, actualPunchMinutes: 920 }); // 35 min late

  const fsdSummary = tardyService.getMonthlySummary('Faisalabad', '2026-08').find((s) => s.employeeId === 'E099');
  const isbSummary = tardyService.getMonthlySummary('Islamabad', '2026-08').find((s) => s.employeeId === 'E099');

  assert.equal(fsdSummary.employeeName, 'Faisalabad Employee');
  assert.equal(fsdSummary.totalPoints, 0);
  assert.equal(isbSummary.employeeName, 'Islamabad Employee');
  assert.equal(isbSummary.totalPoints, 4);

  // Requesting Faisalabad's scope must never include Islamabad's row.
  const fsdAll = tardyService.getMonthlySummary('Faisalabad', '2026-08');
  assert.ok(!fsdAll.some((s) => s.employeeName === 'Islamabad Employee'));
});

test('getMonthlySummary supports an array office scope (restricted_admin with multiple permitted offices)', () => {
  tardyService.upsertDailyRecord('Faisalabad', { employeeId: 'E100', employeeName: 'Multi Test', workDate: '2026-08-11', scheduledStartMinutes: 900, actualPunchMinutes: 900 });
  tardyService.upsertDailyRecord('Lahore', { employeeId: 'E101', employeeName: 'Multi Test 2', workDate: '2026-08-11', scheduledStartMinutes: 900, actualPunchMinutes: 900 });
  tardyService.upsertDailyRecord('Islamabad', { employeeId: 'E102', employeeName: 'Should Not Appear', workDate: '2026-08-11', scheduledStartMinutes: 900, actualPunchMinutes: 900 });

  const scoped = tardyService.getMonthlySummary(['Faisalabad', 'Lahore'], '2026-08');
  assert.ok(scoped.some((s) => s.employeeId === 'E100'));
  assert.ok(scoped.some((s) => s.employeeId === 'E101'));
  assert.ok(!scoped.some((s) => s.employeeId === 'E102'));
});

test('getMonthlySummary with null officeScope (root admin) sees every office', () => {
  const all = tardyService.getMonthlySummary(null, '2026-08');
  assert.ok(all.some((s) => s.office === 'Faisalabad'));
  assert.ok(all.some((s) => s.office === 'Lahore'));
  assert.ok(all.some((s) => s.office === 'Islamabad'));
});

test('getMonthlySummary combines multiple months into ONE row per employee, not one row per month', () => {
  tardyService.upsertDailyRecord('Faisalabad', { employeeId: 'E240', employeeName: 'Multi Month Guy', workDate: '2026-06-10', scheduledStartMinutes: 900, actualPunchMinutes: 910 }); // 10 min -> 1pt
  tardyService.upsertDailyRecord('Faisalabad', { employeeId: 'E240', employeeName: 'Multi Month Guy', workDate: '2026-07-10', scheduledStartMinutes: 900, actualPunchMinutes: 925 }); // 25 min -> 2pt

  const combined = tardyService.getMonthlySummary('Faisalabad', ['2026-06', '2026-07']).find((s) => s.employeeId === 'E240');
  assert.ok(combined, 'exactly one row for this employee across both months, not two');
  assert.equal(combined.totalPoints, 3, 'points combined across both selected months');
  const realCombined = combined.days.filter((d) => !d.synthesizedAbsent);
  assert.equal(realCombined.length, 2, 'both real punch days present in the combined view');
  assert.ok(combined.days.some((d) => d.workDate === '2026-06-10'));
  assert.ok(combined.days.some((d) => d.workDate === '2026-07-10'));

  // A single month still returns ONLY that month's data, unaffected by the multi-month call above.
  const juneOnly = tardyService.getMonthlySummary('Faisalabad', '2026-06').find((s) => s.employeeId === 'E240');
  assert.equal(juneOnly.totalPoints, 1);
  assert.equal(juneOnly.days.filter((d) => !d.synthesizedAbsent).length, 1);
});

test('getMonthlySummary combines per-month flags/notes across multiple selected months', () => {
  tardyService.upsertDailyRecord('Lahore', { employeeId: 'E241', employeeName: 'Flagged Multi', workDate: '2026-06-05', scheduledStartMinutes: 900, actualPunchMinutes: 900 });
  tardyService.upsertDailyRecord('Lahore', { employeeId: 'E241', employeeName: 'Flagged Multi', workDate: '2026-07-05', scheduledStartMinutes: 900, actualPunchMinutes: 900 });
  tardyService.setMonthlyFlag('Lahore', 'E241', '2026-06', false, 'June note');
  tardyService.setMonthlyFlag('Lahore', 'E241', '2026-07', true, 'July note - flagged');

  const combined = tardyService.getMonthlySummary('Lahore', ['2026-06', '2026-07']).find((s) => s.employeeId === 'E241');
  assert.equal(combined.flaggedForReview, true, 'flagged if ANY selected month was flagged');
  assert.match(combined.notes, /June note/);
  assert.match(combined.notes, /July note - flagged/);
});

test('setMonthlyFlag stores a manual flag+notes that getMonthlySummary reflects back', () => {
  tardyService.upsertDailyRecord('Faisalabad', { employeeId: 'E200', employeeName: 'Flag Test', workDate: '2026-08-15', scheduledStartMinutes: 900, actualPunchMinutes: 900 });
  tardyService.setMonthlyFlag('Faisalabad', 'E200', '2026-08', true, 'Repeated lateness pattern - CAP review pending');

  const summary = tardyService.getMonthlySummary('Faisalabad', '2026-08').find((s) => s.employeeId === 'E200');
  assert.equal(summary.flaggedForReview, true);
  assert.equal(summary.notes, 'Repeated lateness pattern - CAP review pending');
});

test('deleteMonthlyRecords removes only the named employee\'s records for that office+month, and clears their flag too', () => {
  tardyService.upsertDailyRecord('Lahore', { employeeId: 'E210', employeeName: 'Delete Me', workDate: '2026-08-05', scheduledStartMinutes: 900, actualPunchMinutes: 910 });
  tardyService.upsertDailyRecord('Lahore', { employeeId: 'E210', employeeName: 'Delete Me', workDate: '2026-08-06', scheduledStartMinutes: 900, actualPunchMinutes: 900 });
  tardyService.upsertDailyRecord('Lahore', { employeeId: 'E211', employeeName: 'Keep Me', workDate: '2026-08-05', scheduledStartMinutes: 900, actualPunchMinutes: 900 });
  tardyService.setMonthlyFlag('Lahore', 'E210', '2026-08', true, 'test note');

  const deleted = tardyService.deleteMonthlyRecords('Lahore', 'E210', '2026-08');
  assert.equal(deleted, 2, 'both of E210\'s August days were deleted');

  const summary = tardyService.getMonthlySummary('Lahore', '2026-08');
  assert.ok(!summary.some((s) => s.employeeId === 'E210'), 'E210 no longer appears at all - nothing left to summarize');
  assert.ok(summary.some((s) => s.employeeId === 'E211'), 'a DIFFERENT employee\'s records in the same office/month must be untouched');

  const row = db.prepare("SELECT * FROM tardy_monthly_flags WHERE office = 'Lahore' AND employee_id = 'E210' AND month = '2026-08'").get();
  assert.equal(row, undefined, 'the stale flag/notes for the now-deleted month must be cleared too');
});

test('deleteMonthlyRecords does not touch a DIFFERENT month\'s records for the same employee', () => {
  tardyService.upsertDailyRecord('Faisalabad', { employeeId: 'E220', employeeName: 'Multi Month', workDate: '2026-07-20', scheduledStartMinutes: 900, actualPunchMinutes: 900 });
  tardyService.upsertDailyRecord('Faisalabad', { employeeId: 'E220', employeeName: 'Multi Month', workDate: '2026-08-20', scheduledStartMinutes: 900, actualPunchMinutes: 900 });

  tardyService.deleteMonthlyRecords('Faisalabad', 'E220', '2026-08');

  assert.ok(tardyService.getMonthlySummary('Faisalabad', '2026-07').some((s) => s.employeeId === 'E220'), 'July record must survive deleting August');
  assert.ok(!tardyService.getMonthlySummary('Faisalabad', '2026-08').some((s) => s.employeeId === 'E220'));
});

test('deleteMonthlyRecords returns 0 when there was nothing to delete, without throwing', () => {
  const deleted = tardyService.deleteMonthlyRecords('Islamabad', 'NOBODY', '2026-08');
  assert.equal(deleted, 0);
});

test('deleteMonthlyRecords never touches Management Personnel or day overrides - those are settings, not synced data', () => {
  // A day override applies to the whole office+date, not just one employee
  // - deliberately using a date no other test in this file touches, and
  // cleaning it up at the end, so it can never silently affect an
  // unrelated employee's arrival-vs-grace-cutoff comparison elsewhere.
  const workDate = '2026-08-29';
  tardyService.upsertDailyRecord('Islamabad', { employeeId: 'E230', employeeName: 'Manager', workDate, scheduledStartMinutes: 900, actualPunchMinutes: 910 });
  tardyService.addManagementPersonnel('Islamabad', 'E230', 'Manager');
  tardyService.setDayOverride('Islamabad', workDate, 915, 'Heavy rain');

  try {
    tardyService.deleteMonthlyRecords('Islamabad', 'E230', '2026-08');

    const stillManagement = tardyService.listManagementPersonnel('Islamabad').some((p) => p.employeeId === 'E230');
    assert.equal(stillManagement, true, 'deleting synced records must not silently remove a Management Personnel entry');
    const stillOverride = tardyService.listDayOverrides('Islamabad', '2026-08').some((o) => o.workDate === workDate);
    assert.equal(stillOverride, true, 'deleting synced records must not silently remove a day override');
  } finally {
    // Cleanup: a day override is NOT scoped to one employee, so leaving it
    // in place would silently affect any other test in this file that
    // later syncs a DIFFERENT employee on this same office+date.
    tardyService.removeDayOverride('Islamabad', workDate);
    tardyService.removeManagementPersonnel('Islamabad', 'E230');
  }
});

test('deleteAllRecordsForScope removes EVERY employee\'s records for one office+month, never touching a different office or month', () => {
  tardyService.upsertDailyRecord('Lahore', { employeeId: 'BULK1', employeeName: 'Bulk One', workDate: '2026-09-05', scheduledStartMinutes: 900, actualPunchMinutes: 900 });
  tardyService.upsertDailyRecord('Lahore', { employeeId: 'BULK2', employeeName: 'Bulk Two', workDate: '2026-09-06', scheduledStartMinutes: 900, actualPunchMinutes: 900 });
  tardyService.upsertDailyRecord('Lahore', { employeeId: 'BULK3', employeeName: 'Different Month', workDate: '2026-10-05', scheduledStartMinutes: 900, actualPunchMinutes: 900 });
  tardyService.upsertDailyRecord('Faisalabad', { employeeId: 'BULK4', employeeName: 'Different Office', workDate: '2026-09-05', scheduledStartMinutes: 900, actualPunchMinutes: 900 });
  tardyService.setMonthlyFlag('Lahore', 'BULK1', '2026-09', true, 'note');

  const deleted = tardyService.deleteAllRecordsForScope('Lahore', '2026-09');
  assert.equal(deleted, 2, 'both September Lahore records (BULK1, BULK2) were deleted');

  const septSummary = tardyService.getMonthlySummary('Lahore', '2026-09');
  assert.equal(septSummary.length, 0, 'nothing left for Lahore in September');
  assert.ok(tardyService.getMonthlySummary('Lahore', '2026-10').some((s) => s.employeeId === 'BULK3'), 'a DIFFERENT month for the same office must survive');
  assert.ok(tardyService.getMonthlySummary('Faisalabad', '2026-09').some((s) => s.employeeId === 'BULK4'), 'a DIFFERENT office for the same month must survive');

  const flagRow = db.prepare("SELECT * FROM tardy_monthly_flags WHERE office = 'Lahore' AND month = '2026-09'").get();
  assert.equal(flagRow, undefined, 'stale flags for the deleted month are cleared too');
});

test('deleteAllRecordsForScope supports an array office scope (restricted_admin) - only deletes within permitted offices', () => {
  tardyService.upsertDailyRecord('Faisalabad', { employeeId: 'BULK10', workDate: '2026-09-10', scheduledStartMinutes: 900, actualPunchMinutes: 900 });
  tardyService.upsertDailyRecord('Islamabad', { employeeId: 'BULK11', workDate: '2026-09-10', scheduledStartMinutes: 900, actualPunchMinutes: 900 });
  tardyService.upsertDailyRecord('Lahore', { employeeId: 'BULK12', workDate: '2026-09-10', scheduledStartMinutes: 900, actualPunchMinutes: 900 });

  tardyService.deleteAllRecordsForScope(['Faisalabad', 'Islamabad'], '2026-09');

  assert.ok(!tardyService.getMonthlySummary('Faisalabad', '2026-09').some((s) => s.employeeId === 'BULK10'));
  assert.ok(!tardyService.getMonthlySummary('Islamabad', '2026-09').some((s) => s.employeeId === 'BULK11'));
  assert.ok(tardyService.getMonthlySummary('Lahore', '2026-09').some((s) => s.employeeId === 'BULK12'), 'Lahore was not in the permitted scope - must survive');
});

test('recordSyncRun + getRecentSyncRuns surfaces sync health, most recent first', () => {
  tardyService.recordSyncRun('Faisalabad', { recordsSynced: 12, errors: [] });
  tardyService.recordSyncRun('Faisalabad', { recordsSynced: 8, errors: [{ date: '2026-08-06', employeeId: 'E005', message: 'DB locked after 3 retries' }] });

  const runs = tardyService.getRecentSyncRuns('Faisalabad');
  assert.equal(runs[0].recordsSynced, 8);
  assert.equal(runs[0].errors.length, 1);
  assert.equal(runs[0].errors[0].message, 'DB locked after 3 retries');
  assert.equal(runs[1].recordsSynced, 12);
});

// --- Management Personnel overlay (2:45 PM shift start instead of 3:00 PM) ---

test('adding an employee to Management Personnel retroactively recomputes an ALREADY-synced day\'s lateness/points', () => {
  const emp = 'E300';
  // Synced by the agent as if a normal 3:00 PM (900) shift - arrived 910 -> 10 min late -> 1 point under the Agent schedule.
  tardyService.upsertDailyRecord('Islamabad', { employeeId: emp, employeeName: 'Bilal', workDate: '2026-08-10', scheduledStartMinutes: 900, actualPunchMinutes: 910 });

  let summary = tardyService.getMonthlySummary('Islamabad', '2026-08').find((s) => s.employeeId === emp);
  assert.equal(summary.totalPoints, 1);
  assert.equal(summary.days.find((d) => d.workDate === '2026-08-10').managementOverride, false);

  tardyService.addManagementPersonnel('Islamabad', emp, 'Bilal');
  summary = tardyService.getMonthlySummary('Islamabad', '2026-08').find((s) => s.employeeId === emp);
  const day = summary.days.find((d) => d.workDate === '2026-08-10');
  // Now measured against 2:45 PM (885): 910 - 885 = 25 min late -> 2 points.
  assert.equal(day.minutesLate, 25);
  assert.equal(day.points, 2);
  assert.equal(day.managementOverride, true);
  assert.equal(day.scheduledStartTime, '2:45 PM');
  assert.equal(summary.totalPoints, 2);

  tardyService.removeManagementPersonnel('Islamabad', emp);
  summary = tardyService.getMonthlySummary('Islamabad', '2026-08').find((s) => s.employeeId === emp);
  assert.equal(summary.totalPoints, 1, 'removing from the list reverts to the agent-synced schedule');
});

test('an employee NOT on the Management Personnel list is completely unaffected', () => {
  tardyService.upsertDailyRecord('Islamabad', { employeeId: 'E301', employeeName: 'Not Management', workDate: '2026-08-11', scheduledStartMinutes: 900, actualPunchMinutes: 910 });
  const summary = tardyService.getMonthlySummary('Islamabad', '2026-08').find((s) => s.employeeId === 'E301');
  assert.equal(summary.totalPoints, 1);
  assert.equal(summary.days[0].managementOverride, false);
});

test('a day override takes precedence over Management Personnel\'s earlier shift start on the same date', () => {
  const emp = 'E302';
  tardyService.addManagementPersonnel('Islamabad', emp, 'Management Rain Test');
  // Management's own effective start is 2:45pm (885) - arriving at 920
  // would normally be 35 min late against THAT (885), landing in the 30-59
  // bracket. A day override to 930 must win instead, making 920 on-time.
  tardyService.upsertDailyRecord('Islamabad', { employeeId: emp, employeeName: 'Management Rain Test', workDate: '2026-08-23', scheduledStartMinutes: 900, actualPunchMinutes: 920 });
  tardyService.setDayOverride('Islamabad', '2026-08-23', 930, 'Office-wide late start');

  const summary = tardyService.getMonthlySummary('Islamabad', '2026-08').find((s) => s.employeeId === emp);
  const day = summary.days.find((d) => d.workDate === '2026-08-23');
  assert.equal(day.scheduledStartTime, '3:30 PM', 'sanity check on the clock-time helper - 930 minutes since midnight is 3:30 PM');
  assert.equal(day.minutesLate, -10, 'computed against the day override (930), not Management\'s usual 885');
  assert.equal(day.waived, true);
  assert.equal(summary.totalPoints, 0);

  tardyService.removeDayOverride('Islamabad', '2026-08-23');
  tardyService.removeManagementPersonnel('Islamabad', emp);
});

test('listManagementPersonnel returns the office-scoped list', () => {
  tardyService.addManagementPersonnel('Faisalabad', 'E310', 'Manager One');
  const list = tardyService.listManagementPersonnel('Faisalabad');
  assert.ok(list.some((r) => r.employeeId === 'E310' && r.employeeName === 'Manager One'));
  assert.ok(!tardyService.listManagementPersonnel('Lahore').some((r) => r.employeeId === 'E310'));
});

// --- Day overrides ("rain day") ---

test('a day override makes that day a FRESH DAY starting at the override time - arrivals at/before it are on-time, arrivals after it are scored against the override time, not the original schedule', () => {
  // Normal schedule is 900 (3:00pm). Day override sets the effective start
  // to 930 (3:30pm) for everyone that day - exactly the same as if the
  // whole office's shift genuinely started at 3:30 instead of 3:00.
  tardyService.upsertDailyRecord('Lahore', { employeeId: 'E320', employeeName: 'Within Override', workDate: '2026-08-20', scheduledStartMinutes: 900, actualPunchMinutes: 920 });
  tardyService.upsertDailyRecord('Lahore', { employeeId: 'E321', employeeName: 'Late Past Override', workDate: '2026-08-20', scheduledStartMinutes: 900, actualPunchMinutes: 975 });

  tardyService.setDayOverride('Lahore', '2026-08-20', 930, 'Heavy rain - office opened late');

  const summary = tardyService.getMonthlySummary('Lahore', '2026-08');
  const within = summary.find((s) => s.employeeId === 'E320');
  const after = summary.find((s) => s.employeeId === 'E321');

  // E320 arrived at 920, before the NEW 930 baseline - fully on-time now,
  // even though 920 is 20 minutes past the ORIGINAL 900 schedule.
  assert.equal(within.totalPoints, 0, 'arrival before the override time is fully on-time');
  assert.equal(within.days[0].waived, true);
  assert.equal(within.days[0].minutesLate, -10, 'minutesLate is recomputed against the override time (920-930), not the original schedule');
  assert.equal(within.lateInstances, 0);
  assert.ok(!within.lateDays.some((d) => d.workDate === '2026-08-20'));

  // E321 arrived at 975 - against the ORIGINAL 900 schedule that would be 75
  // min late (6 points, the 60+ bracket). Against the override's fresh 930
  // baseline it's only 45 min late (4 points, the 30-59 bracket) - proves
  // the whole day recalculates like a genuinely fresh day, not just a
  // binary waive/no-waive on top of the original math.
  assert.equal(after.days[0].minutesLate, 45, 'scored against the override time (975-930), not the original schedule (975-900=75)');
  assert.equal(after.totalPoints, 4, '45 min late lands in the 30-59 min bracket (4 points), not the 60+ bracket (6 points) it would hit against the original schedule');
  assert.equal(after.days[0].waived, false, 'still genuinely late even against the new baseline, so not a waiver');
  assert.ok(after.lateDays.some((d) => d.workDate === '2026-08-20'), 'a genuinely still-late day must keep appearing in lateDays');

  tardyService.removeDayOverride('Lahore', '2026-08-20');
  const revertedWithin = tardyService.getMonthlySummary('Lahore', '2026-08').find((s) => s.employeeId === 'E320');
  const revertedAfter = tardyService.getMonthlySummary('Lahore', '2026-08').find((s) => s.employeeId === 'E321');
  assert.equal(revertedWithin.totalPoints, 2, 'removing the override restores the ORIGINAL schedule - 920-900=20min late = 2 points');
  assert.equal(revertedWithin.days[0].waived, false);
  assert.equal(revertedAfter.totalPoints, 6, 'removing the override restores the original 75-min-late calculation = 6 points (60+ bracket)');
  assert.ok(revertedAfter.lateDays.some((d) => d.workDate === '2026-08-20'));
});

test('a company holiday retroactively zeroes an ALREADY-synced late arrival AND an already-synced absence, for every office, without touching the raw record', () => {
  tardyService.upsertDailyRecord('Faisalabad', { employeeId: 'E330', employeeName: 'Late On Holiday', workDate: '2026-08-21', scheduledStartMinutes: 900, actualPunchMinutes: 940 });
  tardyService.upsertDailyRecord('Faisalabad', { employeeId: 'E331', employeeName: 'Absent On Holiday', workDate: '2026-08-21', scheduledStartMinutes: 900, actualPunchMinutes: null });
  tardyService.upsertDailyRecord('Lahore', { employeeId: 'E332', employeeName: 'Late On Holiday Other Office', workDate: '2026-08-21', scheduledStartMinutes: 900, actualPunchMinutes: 940 });

  // Scoped to the exact single day throughout (not a whole month) - avoids
  // the unrelated auto-absent-fill behavior (a separate feature: any OTHER
  // weekday in range with no record at all also synthesizes as Absent)
  // inflating noPunchDays and making this test about something else.
  const range = { from: '2026-08-21', to: '2026-08-21' };

  const before = tardyService.getMonthlySummary('Faisalabad', range).find((s) => s.employeeId === 'E330');
  assert.equal(before.totalPoints, 4, 'sanity check: normally scores as late before any holiday is declared (40 min late = 30-59 min bracket = 4 points)');

  // Declared AFTER attendance already synced for that date - simulates an
  // unplanned company-wide day off announced the same day.
  tardyService.addHoliday('2026-08-21', 'Unplanned company holiday');

  const lateRow = tardyService.getMonthlySummary('Faisalabad', range).find((s) => s.employeeId === 'E330');
  assert.equal(lateRow.totalPoints, 0, 'a late arrival on a holiday must score zero, retroactively');
  assert.equal(lateRow.lateInstances, 0, 'must not count as a late instance either');
  assert.equal(lateRow.days[0].holiday, true);
  assert.equal(lateRow.days[0].holidayReason, 'Unplanned company holiday');
  assert.equal(lateRow.days[0].minutesLate, 40, 'true lateness still shown for transparency/audit, only scoring is neutralized');
  assert.ok(!lateRow.lateDays.some((d) => d.workDate === '2026-08-21'), 'a holiday day must not appear in the flagged lateDays list');

  const absentRow = tardyService.getMonthlySummary('Faisalabad', range).find((s) => s.employeeId === 'E331');
  assert.equal(absentRow.totalPoints, 0);
  assert.equal(absentRow.noPunchDays, 0, 'an absence on a holiday must NOT count toward noPunchDays either');
  assert.equal(absentRow.days[0].noPunch, true, 'the raw no-punch fact is still shown for transparency');
  assert.equal(absentRow.days[0].holiday, true);

  // Holidays are company-wide (no office column at all) - must apply to every office, not just the one just checked.
  const otherOfficeRow = tardyService.getMonthlySummary('Lahore', range).find((s) => s.employeeId === 'E332');
  assert.equal(otherOfficeRow.totalPoints, 0, 'a holiday applies to every office at once');

  // Removing the holiday restores completely normal scoring - proves this is
  // a pure read-time overlay, never a destructive mutation of the synced row.
  tardyService.removeHoliday('2026-08-21');
  const reverted = tardyService.getMonthlySummary('Faisalabad', range).find((s) => s.employeeId === 'E330');
  assert.equal(reverted.totalPoints, 4, 'removing the holiday restores the original computed points');
  assert.equal(reverted.days[0].holiday, false);
});

test('a future holiday prevents auto-absent synthesis for that date (the existing read-time behavior), unaffected by the new retroactive overlay', () => {
  tardyService.upsertDailyRecord('Islamabad', { employeeId: 'E333', employeeName: 'Pre-Holiday Baseline', workDate: '2026-08-01', scheduledStartMinutes: 900, actualPunchMinutes: 905 });
  tardyService.addHoliday('2026-08-02', 'Public holiday');
  // No record synced at all for 2026-08-02 - fillAbsentDaysForEntry would
  // normally synthesize an Absent day for it, except it's a declared holiday.
  const summary = tardyService.getMonthlySummary('Islamabad', { from: '2026-08-01', to: '2026-08-03' });
  const row = summary.find((s) => s.employeeId === 'E333');
  assert.ok(row, 'employee row must still exist from the one real record');
  assert.ok(!row.days.some((d) => d.workDate === '2026-08-02'), 'a holiday date must never get a synthesized Absent entry at all');
  tardyService.removeHoliday('2026-08-02');
});

test('listDayOverrides returns the office+month-scoped list, and supports no month filter', () => {
  tardyService.setDayOverride('Faisalabad', '2026-08-22', 915, 'Flooding near office');
  const scoped = tardyService.listDayOverrides('Faisalabad', '2026-08');
  assert.ok(scoped.some((o) => o.workDate === '2026-08-22' && o.reason === 'Flooding near office'));
  assert.ok(!tardyService.listDayOverrides('Lahore', '2026-08').some((o) => o.workDate === '2026-08-22'));

  const unfiltered = tardyService.listDayOverrides('Faisalabad');
  assert.ok(unfiltered.some((o) => o.workDate === '2026-08-22'));
});

// --- Manual points override ---

test('setPointsOverride replaces the computed total for that month, recomputes deduction/incentive, and removePointsOverride reverts it', () => {
  tardyService.upsertDailyRecord('Lahore', { employeeId: 'E330', employeeName: 'Override Guy', workDate: '2026-08-05', scheduledStartMinutes: 900, actualPunchMinutes: 940 });

  const original = tardyService.getMonthlySummary('Lahore', '2026-08').find((s) => s.employeeId === 'E330');
  assert.ok(original.totalPoints > 0, 'sanity check - this fixture is actually late');
  assert.equal(original.pointsOverridden, false);

  tardyService.setPointsOverride('Lahore', 'E330', '2026-08', 0, 'HR correction - device clock was wrong that day');
  const overridden = tardyService.getMonthlySummary('Lahore', '2026-08').find((s) => s.employeeId === 'E330');
  assert.equal(overridden.totalPoints, 0);
  assert.equal(overridden.pointsOverridden, true);
  assert.equal(overridden.deductionLabel, 'None');
  assert.equal(overridden.incentiveEligible, true);
  // The raw day-level data (used for the Excel export/audit trail) is
  // untouched - only the aggregate total is overridden, same "read-time
  // overlay, never mutates the synced rows" pattern as day overrides.
  assert.ok(overridden.days[0].points > 0, 'the underlying daily record itself is never rewritten');

  tardyService.removePointsOverride('Lahore', 'E330', '2026-08');
  const reverted = tardyService.getMonthlySummary('Lahore', '2026-08').find((s) => s.employeeId === 'E330');
  assert.equal(reverted.totalPoints, original.totalPoints, 'removing the override restores the normal computed total');
  assert.equal(reverted.pointsOverridden, false);
});

test('a points override on ONE of several combined months only swaps that month\'s slice of the total', () => {
  tardyService.upsertDailyRecord('Lahore', { employeeId: 'E331', employeeName: 'Multi Month Guy', workDate: '2026-08-06', scheduledStartMinutes: 900, actualPunchMinutes: 940 });
  tardyService.upsertDailyRecord('Lahore', { employeeId: 'E331', employeeName: 'Multi Month Guy', workDate: '2026-09-06', scheduledStartMinutes: 900, actualPunchMinutes: 940 });

  const combined = tardyService.getMonthlySummary('Lahore', ['2026-08', '2026-09']).find((s) => s.employeeId === 'E331');
  const augustPoints = combined.totalPoints / 2; // both days identical lateness, so each month contributes half

  tardyService.setPointsOverride('Lahore', 'E331', '2026-08', 0, 'August corrected');
  const afterOverride = tardyService.getMonthlySummary('Lahore', ['2026-08', '2026-09']).find((s) => s.employeeId === 'E331');
  assert.equal(afterOverride.totalPoints, combined.totalPoints - augustPoints, 'only August\'s contribution is replaced (with 0) - September is untouched');
  assert.equal(afterOverride.pointsOverridden, true);

  const augustOnly = tardyService.getMonthlySummary('Lahore', '2026-08').find((s) => s.employeeId === 'E331');
  assert.equal(augustOnly.totalPoints, 0);
  const septemberOnly = tardyService.getMonthlySummary('Lahore', '2026-09').find((s) => s.employeeId === 'E331');
  assert.equal(septemberOnly.totalPoints, augustPoints, 'September alone is unaffected by the August-only override');
  assert.equal(septemberOnly.pointsOverridden, false);

  tardyService.removePointsOverride('Lahore', 'E331', '2026-08');
});

test('listPointsOverrides returns the office+month-scoped list, and supports no month filter', () => {
  tardyService.setPointsOverride('Faisalabad', 'E332', '2026-08', 3, 'Manual correction');
  const scoped = tardyService.listPointsOverrides('Faisalabad', '2026-08');
  assert.ok(scoped.some((o) => o.employeeId === 'E332' && o.overridePoints === 3 && o.reason === 'Manual correction'));
  assert.ok(!tardyService.listPointsOverrides('Lahore', '2026-08').some((o) => o.employeeId === 'E332'));

  const unfiltered = tardyService.listPointsOverrides('Faisalabad');
  assert.ok(unfiltered.some((o) => o.employeeId === 'E332'));

  tardyService.removePointsOverride('Faisalabad', 'E332', '2026-08');
});

test('setDailyPointsOverride corrects ONE specific late day\'s points, leaves other late days and the raw record untouched, and removeDailyPointsOverride reverts it', () => {
  tardyService.upsertDailyRecord('Lahore', { employeeId: 'E340', employeeName: 'Approved Late Guy', workDate: '2026-08-07', scheduledStartMinutes: 900, actualPunchMinutes: 940 }); // 40 min late -> 4 points
  tardyService.upsertDailyRecord('Lahore', { employeeId: 'E340', employeeName: 'Approved Late Guy', workDate: '2026-08-08', scheduledStartMinutes: 900, actualPunchMinutes: 925 }); // 25 min late -> 2 points

  const original = tardyService.getMonthlySummary('Lahore', '2026-08').find((s) => s.employeeId === 'E340');
  assert.equal(original.totalPoints, 6);
  const realOriginal = original.lateDays.filter((d) => !d.synthesizedAbsent);
  assert.equal(realOriginal.length, 2);
  assert.ok(realOriginal.every((d) => d.dailyOverridden === false));

  tardyService.setDailyPointsOverride('Lahore', 'E340', '2026-08-07', 0, 'Approved - client meeting ran late');
  const overridden = tardyService.getMonthlySummary('Lahore', '2026-08').find((s) => s.employeeId === 'E340');
  assert.equal(overridden.totalPoints, 2, 'only the overridden day\'s contribution changes - the 08-08 day is untouched');
  const day07 = overridden.lateDays.find((d) => d.workDate === '2026-08-07');
  const day08 = overridden.lateDays.find((d) => d.workDate === '2026-08-08');
  assert.equal(day07.points, 0);
  assert.equal(day07.dailyOverridden, true);
  assert.equal(day07.dailyOverrideReason, 'Approved - client meeting ran late');
  // Per explicit instruction, an individually-edited day stays VISIBLE in
  // the list even at 0 points (unlike an office-wide day override, which
  // removes the row entirely) - so HR can see and adjust their own edit.
  assert.equal(day08.points, 2);
  assert.equal(day08.dailyOverridden, false);
  // The raw daily record is never rewritten - only the read-time overlay.
  assert.ok(overridden.days.find((d) => d.workDate === '2026-08-07').points === 0, 'display points reflect the override');

  tardyService.removeDailyPointsOverride('Lahore', 'E340', '2026-08-07');
  const reverted = tardyService.getMonthlySummary('Lahore', '2026-08').find((s) => s.employeeId === 'E340');
  assert.equal(reverted.totalPoints, 6, 'removing the override restores the normal computed total');
  assert.equal(reverted.lateDays.find((d) => d.workDate === '2026-08-07').dailyOverridden, false);
});
