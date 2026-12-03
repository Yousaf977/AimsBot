// Offices are open Monday-Saturday (per company knowledge base working
// hours), closed Sunday AND the first Saturday of every month (a paid
// company holiday - see knowledge/companyKnowledge.js holidaySchedule),
// with shifts running 3 PM - midnight. Given the moment a candidate
// completed their application, this returns the day they're invited to walk
// in for interview:
//  - before 3 PM (the shift hasn't started yet) - same day, so the whole
//    morning/early-afternoon's worth of applicants can still be invited in
//    for that day's shift;
//  - at/after 3 PM (that day's shift is already under way) - the next day
//    instead, per the same logic;
// then rolled forward (possibly more than once - e.g. a first Saturday
// immediately followed by Sunday) until it lands on a day the office is
// actually open. This keeps every candidate from the same overnight wave on
// one shared interview day, rather than splitting them across days just
// because some messaged a few minutes either side of midnight.
const SHIFT_START_HOUR = 15; // 3 PM, Pakistan time

// "First Saturday of the month" = any Saturday whose day-of-month is 1-7 -
// there can only ever be one such Saturday per month.
function isFirstSaturdayOfMonth(date) {
  return date.getDay() === 6 && date.getDate() <= 7;
}

function isOfficeClosedForInterviews(date) {
  return date.getDay() === 0 || isFirstSaturdayOfMonth(date);
}

function nextInterviewDate(fromDate = new Date()) {
  const target = new Date(fromDate);

  if (target.getHours() >= SHIFT_START_HOUR) {
    target.setDate(target.getDate() + 1);
  }

  while (isOfficeClosedForInterviews(target)) {
    target.setDate(target.getDate() + 1);
  }

  return target;
}

// Rolls a date forward to the next day the office is actually open (skips
// Sunday and the first Saturday of the month, looping since a first
// Saturday can be immediately followed by a closed Sunday). Used to advance
// a candidate to the next day once their office's daily interview cap (see
// conversation/flowEngine.js MAX_INTERVIEWS_PER_OFFICE_PER_DAY) is already
// full for `date`.
function nextInterviewDayAfter(date) {
  const next = new Date(date);
  do {
    next.setDate(next.getDate() + 1);
  } while (isOfficeClosedForInterviews(next));
  return next;
}

function formatInterviewDate(date) {
  return date.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
}

// Sheet's "Interview Date" column - day name + calendar date, WITH the year
// (unlike formatInterviewDate above, which is for the candidate-facing chat
// message and omits the year since "today" makes it unambiguous there) -
// this is a permanent record that outlives any one year, so the year stays
// explicit. Deliberately no time-of-day - that's what the existing "Date &
// Time" column (when the application was received) is for; this column is
// only ever the calendar day of the walk-in interview itself. `msOrNull`
// null (no interview scheduled yet) returns '' - an empty cell, not a
// misleading date.
function formatInterviewDateForSheet(msOrNull) {
  if (!msOrNull) return '';
  return new Date(msOrNull).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
}

// Sheet "Date & Time" column: 24-hour HH:MM (no seconds) first, then the
// date as "Weekday, Month Day, Year" - e.g. "14:05, Monday, July 20, 2026".
function formatSheetDateTime(date = new Date()) {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const datePart = date.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
  return `${hh}:${mm}, ${datePart}`;
}

const WEEKDAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

// Finds a weekday name mentioned in free-form text (e.g. "reschedule the
// interview on monday") and resolves it to the next real calendar date that
// falls on that weekday - always strictly after `fromDate`, so naming
// today's own weekday means "next week", not "later today". Returns null if
// no weekday name is present. `isSunday`/`isFirstSaturdayHoliday` are
// flagged separately so the caller can explain the office is closed that day
// rather than silently booking it, since neither is ever a valid interview
// day (see isOfficeClosedForInterviews above) - a candidate naming "Saturday"
// specifically might resolve to THE first Saturday of the month depending on
// today's date, which needs the same decline as naming "Sunday" always does.
function resolveRequestedWeekday(text, fromDate = new Date()) {
  const lower = (text || '').toLowerCase();
  // "I can't come on Monday, please move it to Thursday" names two days - the
  // one the candidate WANTS is the last one mentioned that isn't negated, not
  // whichever comes first in the Sunday..Saturday list (a real bug: that
  // booked Monday, the exact day they said they couldn't make).
  const NEGATED_BEFORE = /\b(can'?t|cannot|not|no|unable|busy|except|instead of|nahi|nai)\W+(\w+\W+){0,3}$/;
  let targetDay = -1;
  let fallbackDay = -1;
  let bestPos = -1;
  let fallbackPos = -1;
  WEEKDAY_NAMES.forEach((name, day) => {
    const re = new RegExp(`\\b${name}\\b`, 'g');
    let m;
    while ((m = re.exec(lower))) {
      if (m.index > fallbackPos) {
        fallbackPos = m.index;
        fallbackDay = day;
      }
      const before = lower.slice(Math.max(0, m.index - 40), m.index);
      if (!NEGATED_BEFORE.test(before) && m.index > bestPos) {
        bestPos = m.index;
        targetDay = day;
      }
    }
  });
  if (targetDay === -1) targetDay = fallbackDay;
  if (targetDay === -1) return null;

  const target = new Date(fromDate);
  target.setHours(0, 0, 0, 0);
  do {
    target.setDate(target.getDate() + 1);
  } while (target.getDay() !== targetDay);

  return {
    date: target,
    isSunday: targetDay === 0,
    isFirstSaturdayHoliday: isFirstSaturdayOfMonth(target),
  };
}

// Finds a clock time mentioned in free-form text (e.g. "6:00 PM", "6pm",
// "18:30") and resolves it to {hour, minute} in 24-hour form. Returns null
// if no recognizable numeric time is present - callers fall back to a known
// safe default (e.g. the candidate's already-scheduled time) rather than
// guessing further. Deliberately simple - no word-numbers ("six o'clock") -
// this is meant to parse the voice agent's OWN confirmed read-back text (see
// prompts.py's [RESCHEDULE_TO:...] tag), not raw unconfirmed candidate speech,
// so it's expected to already be in a clean "Weekday H:MM AM/PM" shape.
function parseRequestedTime(text) {
  const match = (text || '').match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (!match) return null;

  let hour = parseInt(match[1], 10);
  const minute = match[2] ? parseInt(match[2], 10) : 0;
  const meridiem = match[3] ? match[3].toLowerCase() : null;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;

  if (meridiem === 'pm' && hour < 12) hour += 12;
  if (meridiem === 'am' && hour === 12) hour = 0;
  return { hour, minute };
}

module.exports = {
  nextInterviewDate,
  nextInterviewDayAfter,
  formatInterviewDate,
  formatInterviewDateForSheet,
  formatSheetDateTime,
  resolveRequestedWeekday,
  parseRequestedTime,
};
