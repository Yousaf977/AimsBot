// Tardy Points Policy - editable constants, not hardcoded logic. See
// tardyCalculator.js for the pure functions that apply these thresholds.
// Matches the policy already documented in knowledge/companyKnowledge.js's
// companyPolicies.tardyPolicy/companyPolicies.leavePolicy text (the same
// numbers the WhatsApp bot already states to candidates/employees) - if you
// change a number here, update that knowledge-base text too so the bot and
// this module never disagree with each other.

// Late-arrival brackets -> points. Evaluated in order, first match wins
// (see minutesLateToPoints in tardyCalculator.js) - each bracket's `max` is
// INCLUSIVE (e.g. exactly 15 minutes late is still bracket 1, exactly 16 is
// bracket 2 - confirmed explicitly so that management arriving exactly at
// 3:00 PM, 15 minutes after their 2:45 PM start, gets 1 point, not 2).
// Applies whether the lateness was approved or not - this module never
// filters by approval status, per explicit policy.
const LATE_BRACKETS = [
  { minMinutes: 1, maxMinutes: 15, points: 1 },
  { minMinutes: 16, maxMinutes: 29, points: 2 },
  { minMinutes: 30, maxMinutes: 59, points: 4 },
  { minMinutes: 60, maxMinutes: Infinity, points: 6 },
];

// Accumulated points (running business month) -> deduction. Evaluated at the
// HIGHEST threshold met, not stacked/summed - e.g. 10 points deducts 1 day
// (the "8 points" threshold), not "1 day" + some fraction of "half day" on
// top. Sorted descending by threshold so the calculator can just take the
// first match. `days` is in whole/half days of salary.
const DEDUCTION_THRESHOLDS = [
  { points: 24, days: 7, label: '1 full week (7 days)' },
  { points: 18, days: 3, label: '3 days' },
  { points: 12, days: 2, label: '2 days' },
  { points: 8, days: 1, label: '1 day' },
  { points: 6, days: 0.5, label: 'Half day' },
];

// Dependability incentive: reaching this many points in the running month
// makes an employee ineligible for that month's incentive (0-6 points is
// still eligible, 7+ is not). Applies uniformly to every employee - per
// explicit confirmation, there is no separate probation-status rule here
// (tardy points/deductions and this incentive check both apply the same way
// whether someone is confirmed or still on probation).
const INCENTIVE_INELIGIBLE_AT_POINTS = 7;

// No grace window - per explicit confirmation, 1 minute late already earns
// the first bracket's point. ZKBio Time.Net's own internal grace-period
// setting (att_timetable.timetable_latecome) is deliberately NOT consulted
// anywhere in this module - lateness is always computed directly from each
// employee's real scheduled shift start time (see tardyCalculator.js).

// Shift-start times, in minutes since midnight, matching
// company_info.py/companyKnowledge.js's WORKING_HOURS_BY_ROLE exactly
// (Management Personnel: 2:45 PM, Agents: 3:00 PM). MANAGEMENT_SHIFT_START_MINUTES
// is only actually applied to an employee listed in the HR-editable
// tardy_management_personnel table (see tardyService.js getMonthlySummary) -
// everyone else keeps whatever scheduled_start_minutes the sync agent itself
// already computed and pushed (its own department-based classification is
// left alone, never overridden, unless HR has explicitly added that
// employee to the list).
const MANAGEMENT_SHIFT_START_MINUTES = 14 * 60 + 45; // 2:45 PM = 885
const AGENT_SHIFT_START_MINUTES = 15 * 60; // 3:00 PM = 900

// Per explicit instruction: a dropdown on every late-or-absent day letting
// HR record the actual circumstance, separate from (and never changing)
// the computed points/minutesLate itself - that stays exactly what
// tardyCalculator.js computed either way, this is purely descriptive. Keys
// are what's stored in tardy_day_classifications.classification; labels are
// what the dropdown/Excel Remarks column actually show.
const DAY_CLASSIFICATIONS = [
  { key: 'informed_late', label: 'Informed Late' },
  { key: 'uninformed_late', label: 'Uninformed Late' },
  { key: 'informed_absent', label: 'Informed Absent' },
  { key: 'uninformed_absent', label: 'Uninformed Absent' },
  { key: 'approved_leave', label: 'Approved Leave' },
  { key: 'unapproved_leave', label: 'Unapproved Leave' },
];
const DAY_CLASSIFICATION_KEYS = DAY_CLASSIFICATIONS.map((c) => c.key);
const DAY_CLASSIFICATION_LABELS = Object.fromEntries(DAY_CLASSIFICATIONS.map((c) => [c.key, c.label]));

module.exports = {
  LATE_BRACKETS,
  DEDUCTION_THRESHOLDS,
  INCENTIVE_INELIGIBLE_AT_POINTS,
  MANAGEMENT_SHIFT_START_MINUTES,
  AGENT_SHIFT_START_MINUTES,
  DAY_CLASSIFICATIONS,
  DAY_CLASSIFICATION_KEYS,
  DAY_CLASSIFICATION_LABELS,
};
