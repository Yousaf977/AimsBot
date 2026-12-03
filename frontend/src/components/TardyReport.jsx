import { Fragment, useEffect, useRef, useState } from 'react';
import { apiFetch, apiDownload, saveBlob } from '../api.js';
import { formatDateTime as formatDate } from '../timeFormat.js';
import Icon from './Icon.jsx';

const CITIES = ['Faisalabad', 'Lahore', 'Islamabad'];

// Mirrors backend/src/services/tardyPolicy.js DAY_CLASSIFICATIONS exactly
// (same keys, same order) - the dropdown on each late/absent day letting HR
// record the actual circumstance.
const DAY_CLASSIFICATIONS = [
  { key: 'informed_late', label: 'Informed Late' },
  { key: 'uninformed_late', label: 'Uninformed Late' },
  { key: 'informed_absent', label: 'Informed Absent' },
  { key: 'uninformed_absent', label: 'Uninformed Absent' },
  { key: 'approved_leave', label: 'Approved Leave' },
  { key: 'unapproved_leave', label: 'Unapproved Leave' },
];

function currentMonth() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

function todayIso() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

// Admin Staff quick-entry (see the "Admin Staff" card below) is meant for
// logging TODAY's check-in/check-out as it happens, not backdating a
// historical record - so there's no date picker, it's always today. No
// separate Scheduled Start field either - per explicit instruction, an
// employee's required time isn't one fixed clock time for everyone
// (real example given: Ali's shift is 1 PM-1 AM one week, 3 PM-3 AM the
// next). It's bootstrapped from their own first-ever Check In here, then
// stays fixed day to day - the "New shift" checkbox is how HR logs a real
// shift change, through this exact same form, never a separate action or
// a code change (see backend tardyService.js addAdminStaffRecord).

// Builds the repeated ?month=X&month=Y query fragment the backend expects
// for one or more selected months (see routes/admin.js parseMonthsParam) -
// shared by every request in this component so they can never drift out of
// sync with each other on how months are sent.
function monthsQueryParam(months) {
  return months.map((m) => `month=${encodeURIComponent(m)}`).join('&');
}

// The Points column, made directly editable per explicit instruction ("HR
// customize ker sakay") - commits on blur, same interaction as the other
// inline-editable cells elsewhere in this app (see CvDatabase.jsx TextCell).
// A small ✕ next to an overridden value clears it back to the computed one.
function PointsCell({ value, overridden, onCommit, onClear }) {
  const [draft, setDraft] = useState(String(value ?? ''));
  useEffect(() => setDraft(String(value ?? '')), [value]);
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
      <input
        type="number"
        min="0"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          const num = Number(draft);
          if (draft !== '' && Number.isInteger(num) && num >= 0 && num !== value) onCommit(num);
        }}
        style={{ width: 56, fontWeight: overridden ? 700 : 400, borderColor: overridden ? 'var(--accent)' : undefined }}
        title={overridden ? 'Manually overridden - not the computed value' : undefined}
      />
      {overridden && (
        <button
          type="button"
          className="secondary"
          style={{ fontSize: 10.5, padding: '1px 5px' }}
          title="Reset to the computed value"
          onClick={onClear}
        >
          ✕
        </button>
      )}
    </span>
  );
}

// The automated replacement for HR's manual Excel tardy-points process -
// pulls already-computed monthly summaries (see backend services/
// tardyService.js/tardyCalculator.js - the actual attendance data comes from
// each office's own local sync agent, a separate small project that reads
// that office's TimeNet.db directly, never from this dashboard). HR can
// review the numbers, flag an employee for manual follow-up, and download
// the same-shape Excel report they used to fill by hand.
export default function TardyReport({ session }) {
  const isAdmin = session?.role === 'admin';
  const isRestrictedAdmin = session?.role === 'restricted_admin';
  const hasOfficeChoice = isAdmin || isRestrictedAdmin;
  const officeChoices = isAdmin ? CITIES : session?.offices || [];

  const [city, setCity] = useState('');
  // Array, not a single string - HR can select more than one month at once
  // (e.g. comparing July+August side by side); every employee's data across
  // all selected months is combined into one row by the backend, not shown
  // as separate rows per month.
  const [months, setMonths] = useState(() => [currentMonth()]);
  // Optional custom date range (e.g. 12 Aug to 12 Sep) - when BOTH are set it
  // replaces the month selection for the summary, Excel export and deletes.
  const [rangeFrom, setRangeFrom] = useState('');
  const [rangeTo, setRangeTo] = useState('');
  const rangeActive = !!rangeFrom && !!rangeTo && rangeFrom <= rangeTo;
  const rangeInvalid = !!rangeFrom && !!rangeTo && rangeFrom > rangeTo;
  const selectionQuery = rangeActive ? `from=${rangeFrom}&to=${rangeTo}` : monthsQueryParam(months);
  const selectionBody = rangeActive ? { from: rangeFrom, to: rangeTo } : months;
  const selectionLabel = rangeActive ? `${rangeFrom} to ${rangeTo}` : months.join(', ');
  const editMonth = rangeActive ? rangeFrom.slice(0, 7) : months[0];
  const [pendingMonth, setPendingMonth] = useState(''); // the native <input type="month"> picker's own value, before "Add" is clicked
  const [summary, setSummary] = useState([]);
  const [syncRuns, setSyncRuns] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null); // summary load failure only
  const [actionError, setActionError] = useState(null); // edit/download failures - don't hide the table
  const loadSeqRef = useRef(0);
  const [downloading, setDownloading] = useState(false);
  const [deletingAll, setDeletingAll] = useState(false);
  const [editingKey, setEditingKey] = useState(null);
  const [editNotes, setEditNotes] = useState('');
  const [editFlagged, setEditFlagged] = useState(false);
  const [savingFlag, setSavingFlag] = useState(false);
  const [expandedKey, setExpandedKey] = useState(null);

  // Management Personnel list (see backend db/index.js's comment on
  // tardy_management_personnel) - an employee on this list has their tardy
  // calculated against the earlier Management shift-start time (2:45 PM)
  // instead of the regular Agent one (3:00 PM), retroactively across every
  // already-synced day the moment they're added - HR doesn't need to wait
  // for a resync or involve the sync agent at all.
  const [managementPersonnel, setManagementPersonnel] = useState([]);
  const [mpError, setMpError] = useState(null);
  const [mpOffice, setMpOffice] = useState(hasOfficeChoice ? officeChoices[0] || '' : session?.office || '');
  const [mpEmployeeId, setMpEmployeeId] = useState('');
  const [mpSaving, setMpSaving] = useState(false);
  const [mpLastAddedNote, setMpLastAddedNote] = useState(null);

  function loadManagementPersonnel() {
    const query = hasOfficeChoice && city ? `?city=${encodeURIComponent(city)}` : '';
    apiFetch(`/admin/tardy/management-personnel${query}`)
      .then((data) => setManagementPersonnel(data.managementPersonnel))
      .catch(() => {});
  }

  useEffect(loadManagementPersonnel, [city]);

  // Just an Employee ID - the name is auto-resolved server-side from that
  // employee's own already-synced attendance data (see backend
  // tardyService.js resolveSyncedEmployeeName), so HR never has to type or
  // spell a name by hand.
  async function addManagementPersonnel(e) {
    e.preventDefault();
    if (!mpOffice || !mpEmployeeId.trim()) return;
    setMpSaving(true);
    setMpError(null);
    setMpLastAddedNote(null);
    try {
      const result = await apiFetch('/admin/tardy/management-personnel', {
        method: 'POST',
        body: JSON.stringify({ office: mpOffice, employeeId: mpEmployeeId.trim() }),
      });
      setMpLastAddedNote(
        result.employeeName
          ? `Added - matched to "${result.employeeName}" from synced attendance data.`
          : `Added - no name found yet for this Employee ID (they haven't been synced yet). It'll fill in automatically once they are.`
      );
      setMpEmployeeId('');
      loadManagementPersonnel();
      load(true); // the summary table's totals for this employee change immediately too
    } catch (err) {
      setMpError(err.message);
    } finally {
      setMpSaving(false);
    }
  }

  async function removeManagementPersonnel(office, employeeId) {
    if (!window.confirm(`Remove ${employeeId} from Management Personnel? Their tardy will go back to the regular Agent shift timing.`)) return;
    try {
      await apiFetch('/admin/tardy/management-personnel', { method: 'DELETE', body: JSON.stringify({ office, employeeId }) });
      loadManagementPersonnel();
      load(true);
    } catch (err) {
      setMpError(err.message);
    }
  }

  // Admin Staff attendance (see backend db/index.js's comment on
  // tardy_admin_staff_records) - staff who never punch ZKBio's biometric
  // device at all (in every office, not just one), so tardy_daily_records
  // has no rows for them today. HR enters their check-in/check-out here per
  // day instead - it feeds into the exact same points calculation as
  // everyone else and shows up in the summary table above immediately.
  const [adminStaffRecords, setAdminStaffRecords] = useState([]);
  const [asError, setAsError] = useState(null);
  const [asLastAddedNote, setAsLastAddedNote] = useState(null);
  const [asOffice, setAsOffice] = useState(hasOfficeChoice ? officeChoices[0] || '' : session?.office || '');
  const [asEmployeeId, setAsEmployeeId] = useState('');
  const [asCheckIn, setAsCheckIn] = useState('');
  const [asCheckOut, setAsCheckOut] = useState('');
  const [asNewShift, setAsNewShift] = useState(false);
  const [asSaving, setAsSaving] = useState(false);

  function loadAdminStaffRecords() {
    const query = hasOfficeChoice && city ? `?city=${encodeURIComponent(city)}` : '';
    apiFetch(`/admin/tardy/admin-staff${query}`)
      .then((data) => setAdminStaffRecords(data.adminStaffRecords))
      .catch(() => {});
  }

  useEffect(loadAdminStaffRecords, [city]);

  // Employee ID plus in/out time is all that's required - the name is
  // resolved automatically server-side (see backend tardyService.js
  // resolveAdminStaffName), same "type it once, never again" convention as
  // Management Personnel above. No separate Scheduled Start field - each
  // employee's required time is bootstrapped from their own first-ever
  // Check In here, then stays fixed. When their actual shift changes (e.g.
  // Ali moving from 1 PM-1 AM to 3 PM-3 AM), check "New shift" and this
  // Check In becomes their new required time from here on - through this
  // same form, nothing else to touch.
  async function addAdminStaffRecord(e) {
    e.preventDefault();
    if (!asOffice || !asEmployeeId.trim()) return;
    setAsSaving(true);
    setAsError(null);
    setAsLastAddedNote(null);
    try {
      const result = await apiFetch('/admin/tardy/admin-staff', {
        method: 'POST',
        body: JSON.stringify({
          office: asOffice,
          employeeId: asEmployeeId.trim(),
          workDate: todayIso(),
          checkInMinutes: asCheckIn ? timeToMinutes(asCheckIn) : null,
          checkOutMinutes: asCheckOut ? timeToMinutes(asCheckOut) : null,
          isNewShift: asNewShift,
        }),
      });
      const nameNote = result.employeeName
        ? `"${result.employeeName}"`
        : `no name on file yet for this Employee ID (first time it's been entered here or anywhere already-synced) - it'll show as their ID for now; add it again later once you have a name and every future entry for this ID will pick it up automatically`;
      const requiredTimeNote = asNewShift
        ? ` New required time set: ${minutesToTimeLabel(result.scheduledStartMinutes)} - every future entry compares against this until changed again.`
        : '';
      setAsLastAddedNote(`Added - ${nameNote}.${requiredTimeNote}`);
      setAsEmployeeId('');
      setAsCheckIn('');
      setAsCheckOut('');
      setAsNewShift(false);
      loadAdminStaffRecords();
      load(true); // the summary table's totals for this employee change immediately too
    } catch (err) {
      setAsError(err.message);
    } finally {
      setAsSaving(false);
    }
  }

  async function removeAdminStaffRecord(office, employeeId, workDate) {
    if (!window.confirm(`Remove this Admin Staff attendance entry for ${employeeId} on ${workDate}? Their tardy points for that day will be removed too.`)) return;
    try {
      await apiFetch('/admin/tardy/admin-staff', { method: 'DELETE', body: JSON.stringify({ office, employeeId, workDate }) });
      loadAdminStaffRecords();
      load(true);
    } catch (err) {
      setAsError(err.message);
    }
  }

  // Day override ("rain day" - see backend db/index.js's comment on
  // tardy_day_overrides) - waives tardy points office-wide for one specific
  // day, for anyone who punched in at or before a chosen cutoff time
  // (arrivals after it still score normally). `graceTime` is a plain
  // "HH:MM" <input type="time"> value, converted to minutes-since-midnight
  // right before sending - the backend/summary math already works in
  // minutes, matching how scheduled_start/actual_punch are stored.
  const [dayOverrides, setDayOverrides] = useState([]);
  const [doError, setDoError] = useState(null);
  const [doOffice, setDoOffice] = useState(hasOfficeChoice ? officeChoices[0] || '' : session?.office || '');
  const [doDate, setDoDate] = useState('');
  const [doGraceTime, setDoGraceTime] = useState('');
  const [doReason, setDoReason] = useState('');
  const [doSaving, setDoSaving] = useState(false);

  function loadDayOverrides() {
    const query = hasOfficeChoice && city ? `?city=${encodeURIComponent(city)}` : '';
    apiFetch(`/admin/tardy/day-overrides${query}`)
      .then((data) => setDayOverrides(data.dayOverrides))
      .catch(() => {});
  }

  useEffect(loadDayOverrides, [city]);

  function timeToMinutes(hhmm) {
    const [h, m] = hhmm.split(':').map(Number);
    return h * 60 + m;
  }

  function minutesToTimeLabel(mins) {
    const h24 = Math.floor(mins / 60);
    const m = mins % 60;
    const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
    return `${h12}:${String(m).padStart(2, '0')} ${h24 >= 12 ? 'PM' : 'AM'}`;
  }

  async function addDayOverride(e) {
    e.preventDefault();
    if (!doOffice || !doDate || !doGraceTime) return;
    setDoSaving(true);
    setDoError(null);
    try {
      await apiFetch('/admin/tardy/day-overrides', {
        method: 'POST',
        body: JSON.stringify({ office: doOffice, workDate: doDate, graceUntilMinutes: timeToMinutes(doGraceTime), reason: doReason.trim() }),
      });
      setDoDate('');
      setDoGraceTime('');
      setDoReason('');
      loadDayOverrides();
      load(true); // any affected employees' totals for that day change immediately
    } catch (err) {
      setDoError(err.message);
    } finally {
      setDoSaving(false);
    }
  }

  async function removeDayOverride(office, workDate) {
    if (!window.confirm(`Remove the grace-period override for ${office} on ${workDate}? Tardy points for that day will go back to normal.`)) return;
    try {
      await apiFetch('/admin/tardy/day-overrides', { method: 'DELETE', body: JSON.stringify({ office, workDate }) });
      loadDayOverrides();
      load(true);
    } catch (err) {
      setDoError(err.message);
    }
  }

  // Company holiday (see backend db/index.js's comment on tardy_holidays) -
  // unlike Day Override above, this is NOT per-office: one date, applies to
  // every office at once, and fully neutralizes that day (zero points, not
  // counted as absent either) retroactively, even for attendance already
  // synced before the holiday was declared - see tardyService.js
  // getMonthlySummary's holiday overlay. Adding/removing is root-admin-only
  // on the backend (requireAdmin) since it silently affects offices the
  // caller may not even have visibility into - the form itself is hidden
  // for anyone who isn't root admin, read-only list shown instead.
  const [holidays, setHolidays] = useState([]);
  const [hDate, setHDate] = useState('');
  const [hReason, setHReason] = useState('');
  const [hSaving, setHSaving] = useState(false);
  const [hError, setHError] = useState(null);

  function loadHolidays() {
    apiFetch('/admin/tardy/holidays')
      .then((data) => setHolidays(data.holidays))
      .catch(() => {});
  }

  useEffect(loadHolidays, []);

  async function addHoliday(e) {
    e.preventDefault();
    if (!hDate) return;
    setHSaving(true);
    setHError(null);
    try {
      await apiFetch('/admin/tardy/holidays', { method: 'POST', body: JSON.stringify({ workDate: hDate, reason: hReason.trim() }) });
      setHDate('');
      setHReason('');
      loadHolidays();
      load(true); // every office's affected employees' totals for that day change immediately
    } catch (err) {
      setHError(err.message);
    } finally {
      setHSaving(false);
    }
  }

  async function removeHoliday(workDate) {
    if (!window.confirm(`Remove the company holiday on ${workDate}? Tardy/absence for that day will go back to normal for every office.`)) return;
    try {
      await apiFetch('/admin/tardy/holidays', { method: 'DELETE', body: JSON.stringify({ workDate }) });
      loadHolidays();
      load(true);
    } catch (err) {
      setHError(err.message);
    }
  }

  // background=true (post-edit refresh) keeps the table mounted so other
  // rows' in-progress inputs survive. Only the newest request is applied.
  function load(background = false) {
    const reqId = ++loadSeqRef.current;
    if (!background) {
      setLoading(true);
      setError(null);
      setActionError(null);
    }
    const query = `?${selectionQuery}${hasOfficeChoice && city ? `&city=${encodeURIComponent(city)}` : ''}`;
    Promise.all([
      apiFetch(`/admin/tardy/summary${query}`),
      apiFetch(`/admin/tardy/sync-health${hasOfficeChoice && city ? `?city=${encodeURIComponent(city)}` : ''}`),
    ])
      .then(([summaryData, healthData]) => {
        if (reqId !== loadSeqRef.current) return;
        setSummary(summaryData.summary);
        setSyncRuns(healthData.runs);
      })
      .catch((err) => reqId === loadSeqRef.current && (background ? setActionError : setError)(err.message))
      .finally(() => reqId === loadSeqRef.current && setLoading(false));
  }

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => load(), [city, months.join(','), rangeActive ? `${rangeFrom}|${rangeTo}` : '']); // stable string dep - `months` is a new array reference every render

  // Removes one month from the selection - per explicit instruction, a
  // double-click on the chip does this (a single click on its own "x" also
  // works, for anyone who doesn't know/try the double-click). Always keeps
  // at least one month selected - an empty selection has nothing sensible
  // to show or query for.
  function removeMonth(m) {
    setMonths((prev) => (prev.length <= 1 ? prev : prev.filter((x) => x !== m)));
  }

  async function handleDownload() {
    setDownloading(true);
    setActionError(null);
    try {
      const query = `?${selectionQuery}${hasOfficeChoice && city ? `&city=${encodeURIComponent(city)}` : ''}`;
      const { blob, filename } = await apiDownload(`/admin/tardy/export${query}`);
      saveBlob(blob, filename);
    } catch (err) {
      setActionError(err.message);
    } finally {
      setDownloading(false);
    }
  }

  // Deletes EVERY employee's tardy records for whatever office/month is
  // currently selected in the filters above - a much bigger blast radius
  // than the per-row delete, so the confirm names the exact scope and how
  // many employees are about to be affected (from the already-loaded
  // `summary`), rather than a generic "are you sure?".
  async function handleDeleteAll() {
    const officeLabel = hasOfficeChoice ? (city || (isAdmin ? 'All cities' : 'all your offices')) : session.office;
    if (
      !window.confirm(
        `Permanently delete ALL tardy records for ${officeLabel}, ${selectionLabel} (${summary.length} employee${summary.length === 1 ? '' : 's'})? This cannot be undone.`
      )
    )
      return;
    setDeletingAll(true);
    setActionError(null);
    try {
      const query = `?${selectionQuery}${hasOfficeChoice && city ? `&city=${encodeURIComponent(city)}` : ''}`;
      await apiFetch(`/admin/tardy/records/all${query}`, { method: 'DELETE' });
      load(true);
    } catch (err) {
      setActionError(err.message);
    } finally {
      setDeletingAll(false);
    }
  }

  function startEdit(row) {
    setEditingKey(`${row.office}::${row.employeeId}`);
    setEditNotes(row.notes || '');
    setEditFlagged(row.flaggedForReview);
  }

  // Manual points override (see backend db/index.js's comment on
  // tardy_points_overrides) - per explicit instruction, HR can directly
  // type a corrected points total. Stored per-month like flags/notes above,
  // so with several months selected this edits the EARLIEST one only - same
  // constraint, same reason (there's no single unambiguous month to attach
  // it to otherwise).
  async function savePointsOverride(row, newPoints) {
    setActionError(null);
    try {
      await apiFetch('/admin/tardy/points-overrides', {
        method: 'POST',
        body: JSON.stringify({ office: row.office, employeeId: row.employeeId, month: editMonth, overridePoints: newPoints }),
      });
      load(true);
    } catch (err) {
      setActionError(err.message);
    }
  }

  async function clearPointsOverride(row) {
    setActionError(null);
    try {
      await apiFetch('/admin/tardy/points-overrides', {
        method: 'DELETE',
        body: JSON.stringify({ office: row.office, employeeId: row.employeeId, month: editMonth }),
      });
      load(true);
    } catch (err) {
      setActionError(err.message);
    }
  }

  // Single-day manual override - per explicit instruction, HR can directly
  // edit ONE specific late day's points (e.g. that late arrival was
  // individually approved), right in the expanded late-days list, instead
  // of overriding the whole month's total.
  async function saveDailyPointsOverride(row, workDate, newPoints) {
    setActionError(null);
    try {
      await apiFetch('/admin/tardy/daily-points-overrides', {
        method: 'POST',
        body: JSON.stringify({ office: row.office, employeeId: row.employeeId, workDate, overridePoints: newPoints }),
      });
      load(true);
    } catch (err) {
      setActionError(err.message);
    }
  }

  async function clearDailyPointsOverride(row, workDate) {
    setActionError(null);
    try {
      await apiFetch('/admin/tardy/daily-points-overrides', {
        method: 'DELETE',
        body: JSON.stringify({ office: row.office, employeeId: row.employeeId, workDate }),
      });
      load(true);
    } catch (err) {
      setActionError(err.message);
    }
  }

  // The classification dropdown on each late/absent day - `classification`
  // is one of DAY_CLASSIFICATIONS' keys above, or '' to clear it back to
  // unclassified. Purely descriptive - never touches points/minutesLate.
  async function setDayClassification(row, workDate, classification) {
    setActionError(null);
    try {
      await apiFetch('/admin/tardy/day-classification', {
        method: 'PATCH',
        body: JSON.stringify({ office: row.office, employeeId: row.employeeId, workDate, classification: classification || null }),
      });
      load(true);
    } catch (err) {
      setActionError(err.message);
    }
  }

  // Flags/notes are stored per-month (see backend tardy_monthly_flags), so
  // when more than one month is selected, this edits the EARLIEST one -
  // the "Edit" form makes that explicit so it's never silently ambiguous
  // which month a note is actually attached to.
  async function saveFlag(row) {
    setSavingFlag(true);
    try {
      await apiFetch('/admin/tardy/flag', {
        method: 'PATCH',
        body: JSON.stringify({ office: row.office, employeeId: row.employeeId, month: editMonth, flagged: editFlagged, notes: editNotes }),
      });
      setEditingKey(null);
      load(true);
    } catch (err) {
      setActionError(err.message);
    } finally {
      setSavingFlag(false);
    }
  }

  // Permanently deletes this employee's tardy records for the currently
  // selected month only (matching what's actually shown/confirmed on
  // screen) - e.g. clearing a bad test sync or a genuinely wrong entry.
  // Does not touch their Management Personnel status or any day override -
  // those are separate settings, not synced data (see backend
  // tardyService.js deleteMonthlyRecords).
  async function deleteRow(row) {
    if (
      !window.confirm(
        `Permanently delete ${row.employeeName || row.employeeId}'s tardy records for ${selectionLabel}? This cannot be undone.`
      )
    )
      return;
    try {
      await apiFetch('/admin/tardy/records', {
        method: 'DELETE',
        body: JSON.stringify({ office: row.office, employeeId: row.employeeId, month: selectionBody }),
      });
      load(true);
    } catch (err) {
      setActionError(err.message);
    }
  }

  const runsWithGaps = syncRuns.filter((r) => r.errors.length > 0);

  return (
    <>
      <div className="card">
        <h2 style={{ margin: 0 }}>Management Personnel</h2>
        <p className="muted" style={{ margin: '4px 0 12px' }}>
          Employees listed here have their tardy calculated against the Management shift start (2:45 PM) instead of
          the regular Agent one (3:00 PM) - takes effect immediately, including already-synced days. Just enter their
          Employee ID - the name is matched automatically from their already-synced attendance data.
        </p>

        <form onSubmit={addManagementPersonnel} className="button-row" style={{ marginTop: 0, flexWrap: 'wrap', gap: 8 }}>
          {hasOfficeChoice && (
            <select value={mpOffice} onChange={(e) => setMpOffice(e.target.value)} style={{ minWidth: 120 }}>
              {officeChoices.map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
          )}
          <input
            type="text"
            placeholder="Employee ID"
            value={mpEmployeeId}
            onChange={(e) => setMpEmployeeId(e.target.value)}
            style={{ width: 130 }}
            required
          />
          <button type="submit" disabled={mpSaving || !mpEmployeeId.trim()}>
            {mpSaving ? 'Adding…' : '+ Add'}
          </button>
        </form>
        {mpError && <p className="status-line error">{mpError}</p>}
        {mpLastAddedNote && <p className="status-line success">{mpLastAddedNote}</p>}

        {managementPersonnel.length === 0 ? (
          <p className="muted" style={{ marginTop: 10 }}>No Management Personnel added yet - everyone is calculated against the regular Agent shift timing.</p>
        ) : (
          <table style={{ marginTop: 10 }}>
            <thead>
              <tr>
                <th>Employee ID</th>
                <th>Name</th>
                {hasOfficeChoice && <th>Office</th>}
                <th></th>
              </tr>
            </thead>
            <tbody>
              {managementPersonnel.map((p) => (
                <tr key={`${p.office}::${p.employeeId}`}>
                  <td>{p.employeeId}</td>
                  <td>{p.employeeName || <span className="muted">—</span>}</td>
                  {hasOfficeChoice && <td>{p.office}</td>}
                  <td>
                    <button className="secondary" onClick={() => removeManagementPersonnel(p.office, p.employeeId)}>
                      Remove
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="card">
        <h2 style={{ margin: 0 }}>Admin Staff</h2>
        <p className="muted" style={{ margin: '4px 0 12px' }}>
          For staff who don't punch ZKBio's biometric device at all (so they'd otherwise never get any tardy points) -
          just enter their Employee ID and today's check-in/check-out. Their name is picked up automatically once
          it's on file, and their required time is set from their very first Check In here (no fixed clock time for
          everyone - each employee's own first entry becomes their baseline). If their actual shift changes later
          (e.g. moving from a 1 PM start to a 3 PM start), tick "New shift" so this Check In becomes their new
          required time going forward. Points are calculated the same way as everyone else and appear in the summary
          above immediately.
        </p>

        <form onSubmit={addAdminStaffRecord} style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'flex-end' }}>
          {hasOfficeChoice && (
            <div>
              <label style={{ display: 'block', fontSize: 11.5, margin: '0 0 3px' }}>Office</label>
              <select value={asOffice} onChange={(e) => setAsOffice(e.target.value)} style={{ minWidth: 120 }}>
                {officeChoices.map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
            </div>
          )}
          <div>
            <label style={{ display: 'block', fontSize: 11.5, margin: '0 0 3px' }}>Employee ID</label>
            <input type="text" placeholder="Employee ID" value={asEmployeeId} onChange={(e) => setAsEmployeeId(e.target.value)} style={{ width: 110 }} required />
          </div>
          <div>
            <label style={{ display: 'block', fontSize: 11.5, margin: '0 0 3px' }}>Check In</label>
            <input type="time" value={asCheckIn} onChange={(e) => setAsCheckIn(e.target.value)} title="Leave blank if they didn't come in at all today" />
          </div>
          <div>
            <label style={{ display: 'block', fontSize: 11.5, margin: '0 0 3px' }}>Check Out</label>
            <input type="time" value={asCheckOut} onChange={(e) => setAsCheckOut(e.target.value)} title="For reference only - doesn't affect tardy points" />
          </div>
          <label className="checkbox-row" style={{ margin: 0, fontSize: 12.5 }}>
            <input type="checkbox" checked={asNewShift} onChange={(e) => setAsNewShift(e.target.checked)} />
            New shift
          </label>
          <button type="submit" disabled={asSaving || !asEmployeeId.trim() || (asNewShift && !asCheckIn)}>
            {asSaving ? 'Adding…' : '+ Add'}
          </button>
        </form>
        {asNewShift && (
          <p className="muted" style={{ fontSize: 12, margin: '4px 0 0' }}>
            "New shift" checked - Check In here will become {asEmployeeId.trim() || 'this employee'}'s new required time from now on (e.g. moving from a 1 PM shift to a 3 PM shift).
          </p>
        )}
        {asError && <p className="status-line error">{asError}</p>}
        {asLastAddedNote && <p className="status-line success">{asLastAddedNote}</p>}

        {adminStaffRecords.length === 0 ? (
          <p className="muted" style={{ marginTop: 10 }}>No Admin Staff attendance entered yet.</p>
        ) : (
          <table style={{ marginTop: 10 }}>
            <thead>
              <tr>
                <th>Date</th>
                <th>Employee ID</th>
                <th>Name</th>
                {hasOfficeChoice && <th>Office</th>}
                <th>Required Time</th>
                <th>Check In</th>
                <th>Check Out</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {adminStaffRecords.map((r) => (
                <tr key={`${r.office}::${r.employeeId}::${r.workDate}`}>
                  <td>{r.workDate}</td>
                  <td>{r.employeeId}</td>
                  <td>{r.employeeName || <span className="muted">—</span>}</td>
                  {hasOfficeChoice && <td>{r.office}</td>}
                  <td>{minutesToTimeLabel(r.scheduledStartMinutes)}</td>
                  <td>{r.checkInMinutes != null ? minutesToTimeLabel(r.checkInMinutes) : <span className="muted">No punch</span>}</td>
                  <td>{r.checkOutMinutes != null ? minutesToTimeLabel(r.checkOutMinutes) : <span className="muted">—</span>}</td>
                  <td>
                    <button className="secondary" onClick={() => removeAdminStaffRecord(r.office, r.employeeId, r.workDate)}>
                      Remove
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="card">
        <h2 style={{ margin: 0 }}>Day Override (rainy day, etc.)</h2>
        <p className="muted" style={{ margin: '4px 0 12px' }}>
          For one specific office+day, makes that day a FRESH DAY starting at the time you set below - anyone who
          punches in at or before it is fully on-time, and anyone after it is scored against THAT time, not the
          original shift start (e.g. a shift that normally starts 3:00 PM, overridden to 3:30 PM, then scores a 4:15
          PM arrival as 45 min late, not 75). Takes effect immediately, even for attendance already synced.
        </p>

        <form onSubmit={addDayOverride} className="button-row" style={{ marginTop: 0, flexWrap: 'wrap', gap: 8, alignItems: 'flex-end' }}>
          {hasOfficeChoice && (
            <div>
              <label style={{ margin: 0 }}>Office</label>
              <select value={doOffice} onChange={(e) => setDoOffice(e.target.value)} style={{ minWidth: 120 }}>
                {officeChoices.map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
            </div>
          )}
          <div>
            <label style={{ margin: 0 }}>Date</label>
            <input type="date" value={doDate} onChange={(e) => setDoDate(e.target.value)} required />
          </div>
          <div>
            <label style={{ margin: 0 }}>Grace until</label>
            <input type="time" value={doGraceTime} onChange={(e) => setDoGraceTime(e.target.value)} required />
          </div>
          <input
            type="text"
            placeholder="Reason (e.g. Heavy rain)"
            value={doReason}
            onChange={(e) => setDoReason(e.target.value)}
            style={{ width: 180 }}
          />
          <button type="submit" disabled={doSaving || !doOffice || !doDate || !doGraceTime}>
            {doSaving ? 'Saving…' : '+ Add Override'}
          </button>
        </form>
        {doError && <p className="status-line error">{doError}</p>}

        {dayOverrides.length === 0 ? (
          <p className="muted" style={{ marginTop: 10 }}>No day overrides set - every day is calculated normally.</p>
        ) : (
          <table style={{ marginTop: 10 }}>
            <thead>
              <tr>
                <th>Date</th>
                {hasOfficeChoice && <th>Office</th>}
                <th>Grace Until</th>
                <th>Reason</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {dayOverrides.map((o) => (
                <tr key={`${o.office}::${o.workDate}`}>
                  <td>{o.workDate}</td>
                  {hasOfficeChoice && <td>{o.office}</td>}
                  <td>{minutesToTimeLabel(o.graceUntilMinutes)}</td>
                  <td>{o.reason || <span className="muted">—</span>}</td>
                  <td>
                    <button className="secondary" onClick={() => removeDayOverride(o.office, o.workDate)}>
                      Remove
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="card">
        <h2 style={{ margin: 0 }}>Company Holiday</h2>
        <p className="muted" style={{ margin: '4px 0 12px' }}>
          For a day the company gives EVERY office off (unplanned or planned) - fully clears tardy/absent for that
          date for every employee, even if attendance already synced before the holiday was declared. Removing it
          restores normal calculation. Sunday is already off by default - this is only for extra days.
        </p>

        {isAdmin ? (
          <form onSubmit={addHoliday} className="button-row" style={{ marginTop: 0, flexWrap: 'wrap', gap: 8, alignItems: 'flex-end' }}>
            <div>
              <label style={{ margin: 0 }}>Date</label>
              <input type="date" value={hDate} onChange={(e) => setHDate(e.target.value)} required />
            </div>
            <input
              type="text"
              placeholder="Reason (e.g. Company anniversary)"
              value={hReason}
              onChange={(e) => setHReason(e.target.value)}
              style={{ width: 220 }}
            />
            <button type="submit" disabled={hSaving || !hDate}>
              {hSaving ? 'Saving…' : '+ Add Holiday'}
            </button>
          </form>
        ) : (
          <p className="muted" style={{ marginTop: 0 }}>Only the root admin can add/remove company holidays - shown here for reference.</p>
        )}
        {hError && <p className="status-line error">{hError}</p>}

        {holidays.length === 0 ? (
          <p className="muted" style={{ marginTop: 10 }}>No company holidays added yet.</p>
        ) : (
          <table style={{ marginTop: 10 }}>
            <thead>
              <tr>
                <th>Date</th>
                <th>Reason</th>
                {isAdmin && <th></th>}
              </tr>
            </thead>
            <tbody>
              {holidays.map((h) => (
                <tr key={h.workDate}>
                  <td>{h.workDate}</td>
                  <td>{h.reason || <span className="muted">—</span>}</td>
                  {isAdmin && (
                    <td>
                      <button className="secondary" onClick={() => removeHoliday(h.workDate)}>
                        Remove
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="card">
      <div className="button-row" style={{ marginTop: 0, justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
        <h2 style={{ margin: 0 }}>Tardy Points{!hasOfficeChoice && ` — ${session.office}`}</h2>
        <div style={{ display: 'flex', gap: 10, alignItems: 'flex-end', flexWrap: 'wrap' }}>
          {hasOfficeChoice && (
            <div>
              <label style={{ margin: 0 }}>Office</label>
              <select value={city} onChange={(e) => setCity(e.target.value)}>
                <option value="">{isAdmin ? 'All cities' : 'All my offices'}</option>
                {officeChoices.map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
            </div>
          )}
          <div>
            <label style={{ margin: 0 }}>Month(s)</label>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              {months.map((m) => (
                <span
                  key={m}
                  className="badge"
                  title="Double-click to remove this month (or click the × )"
                  onDoubleClick={() => removeMonth(m)}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer', userSelect: 'none' }}
                >
                  {m}
                  {months.length > 1 && (
                    <button
                      type="button"
                      onClick={() => removeMonth(m)}
                      title={`Remove ${m}`}
                      style={{ border: 'none', background: 'none', padding: 0, cursor: 'pointer', fontSize: 13, lineHeight: 1, color: 'inherit' }}
                    >
                      ×
                    </button>
                  )}
                </span>
              ))}
              <input
                type="month"
                value={pendingMonth}
                onChange={(e) => {
                  const picked = e.target.value;
                  if (picked && !months.includes(picked)) {
                    setMonths((prev) => [...prev, picked].sort());
                  }
                  setPendingMonth(''); // resets the picker so it's ready to add another
                }}
                style={{ width: 130 }}
                title="Pick a month to add it to the selection above"
              />
            </div>
          </div>
          <div>
            <label style={{ margin: 0 }}>Custom date range</label>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <input type="date" value={rangeFrom} max={rangeTo || undefined} onChange={(e) => setRangeFrom(e.target.value)} title="From date" style={{ width: 140 }} />
              <span className="muted">to</span>
              <input type="date" value={rangeTo} min={rangeFrom || undefined} onChange={(e) => setRangeTo(e.target.value)} title="To date" style={{ width: 140 }} />
              {(rangeFrom || rangeTo) && (
                <button type="button" className="secondary" onClick={() => { setRangeFrom(''); setRangeTo(''); }} title="Clear the date range and go back to month(s)">
                  Clear
                </button>
              )}
            </div>
            {rangeActive && <span className="muted" style={{ fontSize: 11 }}>Showing {rangeFrom} to {rangeTo} (overrides month selection)</span>}
            {rangeInvalid && <span className="status-line error" style={{ fontSize: 11 }}>From date is after To date</span>}
            {(!!rangeFrom !== !!rangeTo) && <span className="muted" style={{ fontSize: 11 }}>Pick both dates to apply</span>}
          </div>
          <button className="secondary" onClick={handleDownload} disabled={downloading}>
            {downloading ? 'Preparing…' : '📊 Download Excel'}
          </button>
          <button
            className="secondary"
            style={{ color: 'var(--danger)' }}
            onClick={handleDeleteAll}
            disabled={deletingAll || summary.length === 0}
            title="Permanently delete every employee's tardy records for the office/month currently selected above"
          >
            {deletingAll ? 'Deleting…' : '🗑 Delete All'}
          </button>
        </div>
      </div>

      {loading && <p className="muted">Loading…</p>}
      {error && <p className="status-line error">{error}</p>}
      {actionError && (
        <p className="status-line error">
          {actionError}{' '}
          <button className="secondary" onClick={() => setActionError(null)} style={{ padding: '0 6px', fontSize: 11 }}>✕</button>
        </p>
      )}

      {!loading && !error && (
        <>
          {runsWithGaps.length > 0 && (
            <div className="status-line error" style={{ marginBottom: 10 }}>
              ⚠ Sync Health: {runsWithGaps.length} recent sync run(s) had unresolved gaps (e.g. TimeNet.db was locked) -
              some days may be missing from the numbers below until the next sync succeeds. Most recent:{' '}
              {runsWithGaps[0].errors.length} issue(s) at {formatDate(runsWithGaps[0].ranAt)}.
            </div>
          )}

          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Employee ID</th>
                  <th>Employee Name</th>
                  {hasOfficeChoice && <th>Office</th>}
                  <th>Late Instances</th>
                  <th>Total Points</th>
                  <th>Deduction</th>
                  <th>No Punch Days</th>
                  <th>Incentive Eligible</th>
                  <th>Flagged / Notes</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {summary.length === 0 && (
                  <tr>
                    <td colSpan={hasOfficeChoice ? 10 : 9} className="muted">
                      No attendance data synced for {rangeActive ? 'this date range' : months.length > 1 ? 'these months' : 'this month'} yet.
                    </td>
                  </tr>
                )}
                {summary.map((row) => {
                  const key = `${row.office}::${row.employeeId}`;
                  const isEditing = editingKey === key;
                  const isExpanded = expandedKey === key;
                  return (
                    <Fragment key={key}>
                      <tr>
                        <td>{row.employeeId}</td>
                        <td>{row.employeeName || <span className="muted">Unnamed</span>}</td>
                        {hasOfficeChoice && <td>{row.office}</td>}
                        <td>
                          {row.lateInstances > 0 || (row.lateDays || []).length > 0 ? (
                            <button
                              className="secondary"
                              style={{ fontSize: 12.5, padding: '2px 8px' }}
                              onClick={() => setExpandedKey(isExpanded ? null : key)}
                              title="Show the exact dates and times"
                            >
                              {row.lateInstances}
                              {row.lateInstances === 0 || (row.lateDays || []).some((d) => d.noPunch) ? ` (${(row.lateDays || []).filter((d) => d.noPunch).length} absent)` : ''} {isExpanded ? '▲' : '▼'}
                            </button>
                          ) : (
                            0
                          )}
                        </td>
                        <td>
                          <PointsCell
                            value={row.totalPoints}
                            overridden={row.pointsOverridden}
                            onCommit={(v) => savePointsOverride(row, v)}
                            onClear={() => clearPointsOverride(row)}
                          />
                        </td>
                        <td>{row.deductionLabel}</td>
                        <td>{row.noPunchDays > 0 ? row.noPunchDays : <span className="muted">0</span>}</td>
                        <td>{row.incentiveEligible ? 'Yes' : 'No'}</td>
                        <td style={{ minWidth: 220 }}>
                          {isEditing ? (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                              {(months.length > 1 || rangeActive) && (
                                <span className="muted" style={{ fontSize: 11 }}>Editing the flag/note for {editMonth} only</span>
                              )}
                              <label className="checkbox-row" style={{ margin: 0 }}>
                                <input type="checkbox" checked={editFlagged} onChange={(e) => setEditFlagged(e.target.checked)} />
                                Flag for review
                              </label>
                              <textarea rows={2} value={editNotes} onChange={(e) => setEditNotes(e.target.value)} placeholder="Notes…" />
                              <div className="button-row" style={{ marginTop: 0 }}>
                                <button onClick={() => saveFlag(row)} disabled={savingFlag}>{savingFlag ? 'Saving…' : 'Save'}</button>
                                <button className="secondary" onClick={() => setEditingKey(null)}>Cancel</button>
                              </div>
                            </div>
                          ) : (
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                              {row.flaggedForReview && <span className="badge error" style={{ fontSize: 10 }}>FLAGGED</span>}
                              <span className="muted" style={{ fontSize: 12.5 }}>{row.notes || '—'}</span>
                              <button className="secondary" style={{ fontSize: 11, padding: '2px 8px' }} onClick={() => startEdit(row)}>Edit</button>
                            </div>
                          )}
                        </td>
                        <td>
                          <button
                            className="secondary"
                            style={{ display: 'flex', alignItems: 'center', color: 'var(--danger)' }}
                            title={`Permanently delete this employee's tardy records for ${selectionLabel}`}
                            onClick={() => deleteRow(row)}
                          >
                            <Icon name="trash" size={15} />
                          </button>
                        </td>
                      </tr>
                      {isExpanded && (
                        <tr key={`${key}-detail`}>
                          <td colSpan={hasOfficeChoice ? 10 : 9} style={{ background: 'var(--accent-soft)', padding: '10px 16px' }}>
                            <strong style={{ fontSize: 12.5 }}>Late / Absent dates for {row.employeeName || row.employeeId}:</strong>
                            <table style={{ marginTop: 6, fontSize: 12.5 }}>
                              <thead>
                                <tr>
                                  <th>Date</th>
                                  <th>Status</th>
                                  <th>Scheduled Start</th>
                                  <th>Actual Arrival</th>
                                  <th>Minutes Late</th>
                                  <th>Points</th>
                                  <th>Classification</th>
                                </tr>
                              </thead>
                              <tbody>
                                {(row.lateDays || []).map((d) => (
                                  <tr key={d.workDate}>
                                    <td>{d.workDate}</td>
                                    <td>{d.noPunch ? 'Absent' : 'Late'}</td>
                                    <td>{d.scheduledStartTime}</td>
                                    <td>{d.noPunch ? <span className="muted">No punch</span> : d.actualPunchTime}</td>
                                    <td>{d.noPunch ? '' : d.minutesLate}</td>
                                    <td>
                                      <PointsCell
                                        value={d.points}
                                        overridden={d.dailyOverridden}
                                        onCommit={(v) => saveDailyPointsOverride(row, d.workDate, v)}
                                        onClear={() => clearDailyPointsOverride(row, d.workDate)}
                                      />
                                    </td>
                                    <td>
                                      <select
                                        value={d.classification || ''}
                                        onChange={(e) => setDayClassification(row, d.workDate, e.target.value)}
                                        style={{ fontSize: 12, padding: '2px 4px' }}
                                      >
                                        <option value="">Not classified</option>
                                        {DAY_CLASSIFICATIONS.map((c) => (
                                          <option key={c.key} value={c.key}>{c.label}</option>
                                        ))}
                                      </select>
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
      </div>
    </>
  );
}
