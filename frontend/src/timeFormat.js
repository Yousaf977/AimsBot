// All CRM data (offices, candidates, messages) is Pakistan-based, so every
// timestamp shown in the dashboard is pinned to Pakistan Standard Time
// regardless of the viewing computer's own system clock/timezone - a stored
// epoch timestamp always represents the real, actual moment a message was
// received; only the DISPLAY should never drift depending on who's looking
// at it or from where.
const TIMEZONE = 'Asia/Karachi';

function formatDateTime(ts) {
  if (!ts) return '';
  return new Date(ts).toLocaleString('en-US', { timeZone: TIMEZONE });
}

function formatShortDateTime(ts) {
  if (!ts) return '';
  return new Date(ts).toLocaleString('en-US', {
    timeZone: TIMEZONE,
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

// Returns a Date object whose year/month/day/hour/etc getters reflect
// Pakistan's current wall-clock time - used anywhere "today"/"now" needs to
// match Pakistan's actual calendar day (e.g. the interview scheduler
// calendar), not whatever day it happens to be on the viewer's own machine.
function getKarachiNow() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(new Date());
  const get = (type) => Number(parts.find((p) => p.type === type)?.value);
  const hour = get('hour');
  return new Date(get('year'), get('month') - 1, get('day'), hour === 24 ? 0 : hour, get('minute'), get('second'));
}

// --- Chat screen: short, relative forms -------------------------------------
const inKarachi = (ts, opts) => new Date(ts).toLocaleString('en-US', { timeZone: TIMEZONE, ...opts });

// "2026-12-18" in Pakistan - equal for two moments on the same calendar day.
function dayKey(ts) {
  return new Date(ts).toLocaleDateString('en-CA', { timeZone: TIMEZONE });
}

function formatClock(ts) {
  return ts ? inKarachi(ts, { hour: 'numeric', minute: '2-digit' }) : '';
}

// "Today", "Yesterday", "Tomorrow", else "Sat, Dec 12" (with the year if it isn't this one).
function formatDayLabel(ts) {
  if (!ts) return '';
  const day = 86400000;
  const key = dayKey(ts);
  const now = Date.now();
  if (key === dayKey(now)) return 'Today';
  if (key === dayKey(now - day)) return 'Yesterday';
  if (key === dayKey(now + day)) return 'Tomorrow';
  const sameYear = key.slice(0, 4) === dayKey(now).slice(0, 4);
  return inKarachi(ts, { weekday: 'short', month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) });
}

// Chat list: the time today, otherwise the day.
function formatListTime(ts) {
  if (!ts) return '';
  if (dayKey(ts) === dayKey(Date.now())) return formatClock(ts);
  if (dayKey(ts) === dayKey(Date.now() - 86400000)) return 'Yesterday';
  return inKarachi(ts, { month: 'short', day: 'numeric' });
}

export { formatDateTime, formatShortDateTime, getKarachiNow, dayKey, formatClock, formatDayLabel, formatListTime };
