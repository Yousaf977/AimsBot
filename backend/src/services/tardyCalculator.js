// tardyCalculator.js - Pure calculation logic for the Tardy Points Policy.
// No DB calls anywhere in this file, on purpose (see tests in
// tests/tardyCalculator.test.js) - the policy math has to be independently
// verifiable and testable without a database or a real TimeNet.db file in
// front of it. All thresholds live in tardyPolicy.js, not hardcoded here.

const { LATE_BRACKETS, DEDUCTION_THRESHOLDS, INCENTIVE_INELIGIBLE_AT_POINTS } = require('./tardyPolicy');

// minutesLate <= 0 means on time or early - zero points, not an error case.
// No grace window is applied here (per explicit confirmation) - whatever
// minutesLate is passed in is trusted as already computed directly from the
// employee's real scheduled shift start time (see resolveMinutesLate below).
function minutesLateToPoints(minutesLate) {
  if (minutesLate == null || minutesLate <= 0) return 0;
  for (const bracket of LATE_BRACKETS) {
    if (minutesLate >= bracket.minMinutes && minutesLate <= bracket.maxMinutes) {
      return bracket.points;
    }
  }
  return 0; // unreachable given LATE_BRACKETS' last bracket is open-ended (Infinity), kept as a safe fallback
}

// Straightforward subtraction, expressed as "minutes since midnight" for
// both sides so callers don't need to hand this function Date objects (see
// resolveShiftStartMinutes/resolvePunchMinutes in attendanceSync.js, which
// do the timezone-aware conversion before calling in - see requirement #6:
// this function itself is timezone-agnostic, it just does arithmetic on
// two already-normalized numbers).
function computeMinutesLate(scheduledStartMinutes, actualPunchMinutes) {
  return actualPunchMinutes - scheduledStartMinutes;
}

// Evaluated at the HIGHEST threshold met, never stacked/summed - e.g. 10
// accumulated points deducts exactly 1 day (the "8 points" threshold), not
// "1 day" plus part of the "half day" threshold on top of it.
// DEDUCTION_THRESHOLDS is sorted descending by points, so the first match
// (highest threshold <= totalPoints) is the answer. Returns null if
// totalPoints is below even the lowest threshold - no deduction at all.
function pointsToDeduction(totalPoints) {
  for (const threshold of DEDUCTION_THRESHOLDS) {
    if (totalPoints >= threshold.points) {
      return { days: threshold.days, label: threshold.label };
    }
  }
  return null;
}

// Eligible unless totalPoints has reached the ineligibility threshold (7+).
// Applies the same way to every employee - no probation-specific carve-out
// (see tardyPolicy.js's comment on INCENTIVE_INELIGIBLE_AT_POINTS).
function isIncentiveEligible(totalPoints) {
  return totalPoints < INCENTIVE_INELIGIBLE_AT_POINTS;
}

// Computes one employee/day's result from already-resolved inputs.
//   scheduledStartMinutes: minutes since midnight the employee's shift was
//     supposed to start that day (per their actual assigned shift - see
//     requirement #5, this varies: Management starts 2:45 PM, Agents 3:00 PM).
//   actualPunchMinutes: minutes since midnight of the day's counted arrival
//     punch (see EARLIEST-PUNCH-WINS convention below), or null if there was
//     no punch at all that day.
// A missing punch is NEVER silently scored as "on time" (0 points) - it's a
// distinct, separately-flagged case (see requirement #2) so HR can tell "no
// data" apart from "genuinely on time" when reviewing the report.
function calculateDayRecord({ scheduledStartMinutes, actualPunchMinutes }) {
  if (actualPunchMinutes == null) {
    return { noPunch: true, minutesLate: null, points: 0 };
  }
  if (scheduledStartMinutes == null) {
    // Shift couldn't be resolved for this employee/day (see
    // resolveShiftForEmployee in attendanceSync.js) - same "can't score this,
    // don't guess" treatment as a missing punch, just for a different reason.
    return { noPunch: true, minutesLate: null, points: 0, reason: 'shift_unresolved' };
  }
  const minutesLate = computeMinutesLate(scheduledStartMinutes, actualPunchMinutes);
  return { noPunch: false, minutesLate, points: minutesLateToPoints(minutesLate) };
}

// Aggregates a whole month's worth of already-calculated daily records (see
// calculateDayRecord above - dailyRecords is typically read straight back
// out of the tardy_daily_records table by tardyService.js) into the
// per-employee monthly summary the Excel export and dashboard use.
function summarizeMonth(dailyRecords) {
  let totalPoints = 0;
  let lateInstances = 0;
  let noPunchDays = 0;

  for (const record of dailyRecords) {
    totalPoints += record.points || 0;
    if (!record.noPunch && record.minutesLate > 0) lateInstances += 1;
    if (record.noPunch) noPunchDays += 1;
  }

  const deduction = pointsToDeduction(totalPoints);
  return {
    totalPoints,
    lateInstances,
    noPunchDays,
    deductionDays: deduction ? deduction.days : 0,
    deductionLabel: deduction ? deduction.label : 'None',
    incentiveEligible: isIncentiveEligible(totalPoints),
  };
}

module.exports = {
  minutesLateToPoints,
  computeMinutesLate,
  pointsToDeduction,
  isIncentiveEligible,
  calculateDayRecord,
  summarizeMonth,
};
