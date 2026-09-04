// Dedicated, deterministic coverage for the "office closed on the first
// Saturday of every month" rule (per the company holiday schedule - see
// knowledge/companyKnowledge.js holidaySchedule) added to
// utils/dates.js nextInterviewDate/nextInterviewDayAfter/
// resolveRequestedWeekday. Uses fixed, explicit dates throughout (never
// `new Date()` with no argument) so these tests give the same answer no
// matter what day they actually run on - critical here since the triggering
// real-world case (Saturday August 1st, 2026) is a fixed calendar fact, not
// something that stays true indefinitely.

const test = require('node:test');
const assert = require('node:assert/strict');
const { nextInterviewDate, nextInterviewDayAfter, resolveRequestedWeekday } = require('../src/utils/dates');

function d(y, m, day, hour = 10) {
  return new Date(y, m - 1, day, hour);
}

test('applying before the shift cutoff, ON the closed Sunday right after the first Saturday, still rolls forward to Monday', () => {
  // Before 3pm means "same day" UNLESS that day is itself closed - Sunday
  // Aug 2, 2026 falls right after the first Saturday (Aug 1) and must still
  // roll all the way to Monday Aug 3, not just accept Sunday as-is.
  const result = nextInterviewDate(d(2026, 8, 2, 10));
  assert.equal(result.getFullYear(), 2026);
  assert.equal(result.getMonth(), 7); // August (0-indexed)
  assert.equal(result.getDate(), 3); // Monday Aug 3
  assert.equal(result.getDay(), 1); // Monday
});

test('applying ON the first Saturday itself (e.g. very early that morning) still rolls forward past it', () => {
  const result = nextInterviewDate(d(2026, 8, 1, 10)); // Saturday Aug 1, before shift cutoff
  assert.equal(result.getDate(), 3);
  assert.equal(result.getDay(), 1);
});

test('a LATER Saturday in the same month (not the 1st-7th) is a completely normal working day', () => {
  const result = nextInterviewDate(d(2026, 8, 7, 16)); // Friday Aug 7, AFTER cutoff -> "tomorrow" = Sat Aug 8
  assert.equal(result.getDate(), 8);
  assert.equal(result.getDay(), 6); // Saturday - NOT skipped, since the 8th isn't the first Saturday
});

test('after the 3pm shift cutoff on the day before a first Saturday, still correctly skips to Monday (not just Sunday)', () => {
  const result = nextInterviewDate(d(2026, 7, 31, 16)); // Friday 4pm - after cutoff -> "tomorrow" = Sat Aug 1
  assert.equal(result.getDate(), 3);
  assert.equal(result.getDay(), 1);
});

test('nextInterviewDayAfter (used when a day is fully booked) also skips a first Saturday immediately followed by Sunday', () => {
  const fromFriday = d(2026, 7, 31, 10); // any day right before the closed stretch
  const result = nextInterviewDayAfter(fromFriday);
  assert.equal(result.getDate(), 3);
  assert.equal(result.getDay(), 1);
});

test('nextInterviewDayAfter rolling off an ordinary day just goes to the very next day, unaffected', () => {
  const result = nextInterviewDayAfter(d(2026, 8, 3, 10)); // Monday Aug 3
  assert.equal(result.getDate(), 4);
  assert.equal(result.getDay(), 2); // Tuesday
});

test('resolveRequestedWeekday flags isFirstSaturdayHoliday when "Saturday" resolves to the 1st-7th of the month', () => {
  const resolved = resolveRequestedWeekday('please reschedule to saturday', d(2026, 7, 29, 10)); // Wednesday July 29
  assert.equal(resolved.date.getDate(), 1);
  assert.equal(resolved.date.getMonth(), 7); // August
  assert.equal(resolved.isFirstSaturdayHoliday, true);
  assert.equal(resolved.isSunday, false);
});

test('resolveRequestedWeekday does NOT flag a later, ordinary Saturday as the holiday', () => {
  const resolved = resolveRequestedWeekday('please reschedule to saturday', d(2026, 8, 3, 10)); // Monday Aug 3 -> next Saturday is Aug 8
  assert.equal(resolved.date.getDate(), 8);
  assert.equal(resolved.isFirstSaturdayHoliday, false);
});

test('resolveRequestedWeekday still flags Sunday correctly, independent of the new first-Saturday check', () => {
  const resolved = resolveRequestedWeekday('reschedule to sunday', d(2026, 7, 29, 10));
  assert.equal(resolved.isSunday, true);
  assert.equal(resolved.isFirstSaturdayHoliday, false);
});
