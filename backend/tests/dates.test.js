// formatInterviewDateForSheet - the Google Sheet's new "Interview Date"
// column (day name + calendar date + year, no time-of-day). Kept as a
// small standalone pure-function test since it's the one bit of new logic
// in utils/dates.js that doesn't already get exercised indirectly through
// a candidate-facing chat message.

const test = require('node:test');
const assert = require('node:assert/strict');

const { formatInterviewDateForSheet } = require('../src/utils/dates');

test('formatInterviewDateForSheet formats a real date as "Weekday, Month Day, Year" with no time', () => {
  // 2026-08-24 is a Monday.
  const ms = new Date('2026-08-24T14:45:00').getTime();
  assert.equal(formatInterviewDateForSheet(ms), 'Monday, August 24, 2026');
});

test('formatInterviewDateForSheet returns an empty string for null/undefined - never a misleading date', () => {
  assert.equal(formatInterviewDateForSheet(null), '');
  assert.equal(formatInterviewDateForSheet(undefined), '');
  assert.equal(formatInterviewDateForSheet(0), '');
});

test('formatInterviewDateForSheet never includes a time component, unlike formatSheetDateTime', () => {
  const ms = new Date('2026-12-31T23:59:00').getTime();
  const result = formatInterviewDateForSheet(ms);
  assert.doesNotMatch(result, /\d{1,2}:\d{2}/);
  assert.equal(result, 'Thursday, December 31, 2026');
});
