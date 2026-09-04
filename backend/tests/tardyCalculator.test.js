// Pure policy-math tests for tardyCalculator.js - no DB, no fixtures beyond
// plain numbers, since this file has zero DB calls by design. Real salary
// deductions depend on these boundaries being exactly right (per explicit
// instruction), so every bracket edge is tested on both sides.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  minutesLateToPoints,
  computeMinutesLate,
  pointsToDeduction,
  isIncentiveEligible,
  calculateDayRecord,
  summarizeMonth,
} = require('../src/services/tardyCalculator');

// --- Late-arrival brackets (no grace window - 1 minute late already counts) -

test('exactly on time (0 minutes late) earns 0 points', () => {
  assert.equal(minutesLateToPoints(0), 0);
});

test('arriving early (negative minutes late) earns 0 points, not negative points', () => {
  assert.equal(minutesLateToPoints(-5), 0);
});

test('1 minute late (zero-tolerance boundary) earns 1 point', () => {
  assert.equal(minutesLateToPoints(1), 1);
});

test('15 minutes late (bracket 1 upper boundary - e.g. management arriving exactly at 3:00 PM) earns 1 point', () => {
  assert.equal(minutesLateToPoints(15), 1);
});

test('16 minutes late (bracket 2 lower boundary) earns 2 points', () => {
  assert.equal(minutesLateToPoints(16), 2);
});

test('29 minutes late (bracket 2 upper boundary) earns 2 points', () => {
  assert.equal(minutesLateToPoints(29), 2);
});

test('30 minutes late (bracket 3 lower boundary) earns 4 points', () => {
  assert.equal(minutesLateToPoints(30), 4);
});

test('59 minutes late (bracket 3 upper boundary) earns 4 points', () => {
  assert.equal(minutesLateToPoints(59), 4);
});

test('60 minutes late (bracket 4 lower boundary) earns 6 points', () => {
  assert.equal(minutesLateToPoints(60), 6);
});

test('a very large lateness (e.g. 500 minutes) still earns 6 points, not more', () => {
  assert.equal(minutesLateToPoints(500), 6);
});

test('computeMinutesLate is plain subtraction of minutes-since-midnight', () => {
  assert.equal(computeMinutesLate(900, 904), 4); // shift starts 15:00 (900 min), punch at 15:04
  assert.equal(computeMinutesLate(900, 895), -5); // arrived 5 minutes early
});

// --- Deduction thresholds (highest threshold met, never stacked) -----------

test('below 6 points: no deduction at all', () => {
  assert.equal(pointsToDeduction(0), null);
  assert.equal(pointsToDeduction(5), null);
});

test('exactly 6 points -> half day deducted', () => {
  assert.deepEqual(pointsToDeduction(6), { days: 0.5, label: 'Half day' });
});

test('7 points (between 6 and 8) still only half day - the 6-point threshold, not stacked toward 8', () => {
  assert.deepEqual(pointsToDeduction(7), { days: 0.5, label: 'Half day' });
});

test('exactly 8 points -> 1 day deducted', () => {
  assert.deepEqual(pointsToDeduction(8), { days: 1, label: '1 day' });
});

test('exactly 12 points -> 2 days deducted', () => {
  assert.deepEqual(pointsToDeduction(12), { days: 2, label: '2 days' });
});

test('exactly 18 points -> 3 days deducted', () => {
  assert.deepEqual(pointsToDeduction(18), { days: 3, label: '3 days' });
});

test('exactly 24 points -> 1 full week deducted', () => {
  assert.deepEqual(pointsToDeduction(24), { days: 7, label: '1 full week (7 days)' });
});

test('30 points (above the highest threshold) still deducts only 1 week, not stacked further', () => {
  assert.deepEqual(pointsToDeduction(30), { days: 7, label: '1 full week (7 days)' });
});

test('10 points deducts exactly 1 day (the 8-point threshold) - proves thresholds are NOT stacked/summed', () => {
  // A naive "sum every threshold met" bug would give 0.5 + 1 = 1.5 days here - must be exactly 1.
  assert.deepEqual(pointsToDeduction(10), { days: 1, label: '1 day' });
});

// --- Dependability incentive eligibility ------------------------------------

test('0-6 points: still eligible for the incentive', () => {
  assert.equal(isIncentiveEligible(0), true);
  assert.equal(isIncentiveEligible(6), true);
});

test('exactly 7 points: no longer eligible', () => {
  assert.equal(isIncentiveEligible(7), false);
});

test('well above 7 points: still not eligible', () => {
  assert.equal(isIncentiveEligible(20), false);
});

// --- Day-level record calculation -------------------------------------------

test('calculateDayRecord: on-time arrival', () => {
  const result = calculateDayRecord({ scheduledStartMinutes: 900, actualPunchMinutes: 900 });
  assert.deepEqual(result, { noPunch: false, minutesLate: 0, points: 0 });
});

test('calculateDayRecord: late arrival computes minutesLate and points together', () => {
  const result = calculateDayRecord({ scheduledStartMinutes: 900, actualPunchMinutes: 920 }); // 20 min late
  assert.equal(result.noPunch, false);
  assert.equal(result.minutesLate, 20);
  assert.equal(result.points, 2); // bracket 2 (16-29 min)
});

test('calculateDayRecord: a missing punch is flagged, NOT silently scored as on-time', () => {
  const result = calculateDayRecord({ scheduledStartMinutes: 900, actualPunchMinutes: null });
  assert.equal(result.noPunch, true);
  assert.equal(result.minutesLate, null);
  assert.equal(result.points, 0, 'a missing punch must contribute 0 points, never guessed points');
});

test('calculateDayRecord: an unresolvable shift (no scheduledStartMinutes) is also flagged, not guessed', () => {
  const result = calculateDayRecord({ scheduledStartMinutes: null, actualPunchMinutes: 905 });
  assert.equal(result.noPunch, true);
  assert.equal(result.reason, 'shift_unresolved');
});

// --- Monthly aggregation -----------------------------------------------------

test('summarizeMonth sums points across the month and applies the deduction/incentive rules to the total', () => {
  const days = [
    calculateDayRecord({ scheduledStartMinutes: 900, actualPunchMinutes: 900 }), // on time, 0 pts
    calculateDayRecord({ scheduledStartMinutes: 900, actualPunchMinutes: 910 }), // 10 min late, 1 pt
    calculateDayRecord({ scheduledStartMinutes: 900, actualPunchMinutes: 920 }), // 20 min late, 2 pts
    calculateDayRecord({ scheduledStartMinutes: 900, actualPunchMinutes: 935 }), // 35 min late, 4 pts
    calculateDayRecord({ scheduledStartMinutes: 900, actualPunchMinutes: null }), // no punch
  ];
  const summary = summarizeMonth(days);

  assert.equal(summary.totalPoints, 7); // 0 + 1 + 2 + 4
  assert.equal(summary.lateInstances, 3);
  assert.equal(summary.noPunchDays, 1);
  assert.deepEqual({ days: summary.deductionDays, label: summary.deductionLabel }, { days: 0.5, label: 'Half day' });
  assert.equal(summary.incentiveEligible, false); // 7 points -> ineligible
});

test('summarizeMonth with zero late days: no deduction, still incentive-eligible', () => {
  const days = [
    calculateDayRecord({ scheduledStartMinutes: 900, actualPunchMinutes: 900 }),
    calculateDayRecord({ scheduledStartMinutes: 900, actualPunchMinutes: 895 }),
  ];
  const summary = summarizeMonth(days);

  assert.equal(summary.totalPoints, 0);
  assert.equal(summary.deductionDays, 0);
  assert.equal(summary.deductionLabel, 'None');
  assert.equal(summary.incentiveEligible, true);
});

test('summarizeMonth: an empty month (no records at all) is well-defined, not an error', () => {
  const summary = summarizeMonth([]);
  assert.equal(summary.totalPoints, 0);
  assert.equal(summary.deductionDays, 0);
  assert.equal(summary.incentiveEligible, true);
});
