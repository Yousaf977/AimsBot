import { Fragment, useEffect, useState } from 'react';
import { apiFetch, apiDownload, saveBlob } from '../api.js';
import { formatDateTime as formatDate } from '../timeFormat.js';
import { supportsFileSystemAccess, startAutoSync, stopAutoSync, resumeAutoSyncOnLoad } from '../localZkbioSync.js';
import Icon from './Icon.jsx';

const CITIES = ['Faisalabad', 'Lahore', 'Islamabad'];

function currentMonth() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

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
  const [pendingMonth, setPendingMonth] = useState(''); // the native <input type="month"> picker's own value, before "Add" is clicked
  const [summary, setSummary] = useState([]);
  const [syncRuns, setSyncRuns] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [downloading, setDownloading] = useState(false);
  const [deletingAll, setDeletingAll] = useState(false);
  const [editingKey, setEditingKey] = useState(null);
  const [editNotes, setEditNotes] = useState('');
  const [editFlagged, setEditFlagged] = useState(false);
  const [savingFlag, setSavingFlag] = useState(false);
  const [expandedKey, setExpandedKey] = useState(null);

  // Sync agent status - visible to EVERY role that can see this tab at all
  // (root admin sees all offices, restricted_admin/office HR see only their
  // own), scoped automatically the exact same way /tardy/summary already is
  // (resolveOfficeScopeFor server-side - an office login always gets back
  // only its own office's runs no matter what). Normal state is just a
  // status light - nothing to click. A pairing code/"Connect" button only
  // ever appears for root admin (matches the backend's requireAdmin on the
  // regenerate route - HR/restricted_admin can't call it, so they never see
  // it) on an office that isn't connected yet; once connected, the code
  // disappears for good unless the key is ever regenerated. Deliberately
  // lives here, not on the WhatsApp Numbers card - this has nothing to do
  // with Meta/WhatsApp linking, which is already handled by its own
  // phone_number_id/WABA id, not a code.
  const statusCities = isAdmin ? CITIES : isRestrictedAdmin ? session?.offices || [] : session?.office ? [session.office] : [];
  const [officesForSync, setOfficesForSync] = useState([]); // admin-only: real tardySyncApiKey presence + pairing
  const [syncHealthAll, setSyncHealthAll] = useState([]);
  const [pairingCity, setPairingCity] = useState(null);
  const [pairInfoByCity, setPairInfoByCity] = useState({});
  const [pairErrorByCity, setPairErrorByCity] = useState({});
  const [syncNowCity, setSyncNowCity] = useState(null);
  const [syncNowMessageByCity, setSyncNowMessageByCity] = useState({});
  // Which offices currently have auto-sync running IN THIS TAB (see
  // localZkbioSync.js - re-reads the connected local file every 5 minutes on
  // its own, no more clicking, for as long as this tab stays open).
  const [autoSyncCities, setAutoSyncCities] = useState(() => new Set());

  // Resume auto-sync on page load for any office it was left running for
  // (localStorage-remembered) - so reloading the dashboard, or leaving it
  // open overnight, doesn't silently stop the syncing.
  useEffect(() => {
    resumeAutoSyncOnLoad(apiFetch, (cityName, r) => {
      setAutoSyncCities((prev) => new Set(prev).add(cityName));
      setSyncNowMessageByCity((prev) => ({
        ...prev,
        [cityName]: r.ok
          ? `Auto-synced ${r.result.recordsSynced} record(s) - ${new Date().toLocaleTimeString()}`
          : `Auto-sync error: ${r.error.message}`,
      }));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function handleStopSync(cityName) {
    stopAutoSync(cityName);
    setAutoSyncCities((prev) => {
      const next = new Set(prev);
      next.delete(cityName);
      return next;
    });
  }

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
      load(); // the summary table's totals for this employee change immediately too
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
      load();
    } catch (err) {
      setMpError(err.message);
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
      load(); // any affected employees' totals for that day change immediately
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
      load();
    } catch (err) {
      setDoError(err.message);
    }
  }

  function loadSyncStatus() {
    if (!statusCities.length) return;
    const calls = [apiFetch('/admin/tardy/sync-health')];
    if (isAdmin) calls.push(apiFetch('/admin/offices'));
    Promise.all(calls)
      .then(([healthData, officesData]) => {
        setSyncHealthAll(healthData.runs);
        if (officesData) setOfficesForSync(officesData.offices);
      })
      .catch(() => {});
  }

  useEffect(loadSyncStatus, [isAdmin, isRestrictedAdmin, session?.office]);

  // "Synced Xm ago" (green) if the most recent run for this city succeeded
  // within the last hour, "Stale" (amber) if older than that, "Sync issue"
  // (red) if the most recent run reported errors. "Not connected yet" only
  // shows when the caller actually knows there's no key at all (root admin,
  // via officesForSync) - HR/restricted_admin don't get that signal, so a
  // city with no runs yet just reads "No sync yet" rather than asserting
  // something they can't actually confirm either way.
  function syncStatusFor(city, knowsConnection, hasKey) {
    if (knowsConnection && !hasKey) return { level: 'none', text: 'Not connected yet' };
    const runsForCity = syncHealthAll.filter((r) => r.office === city).sort((a, b) => b.ranAt - a.ranAt);
    if (!runsForCity.length) return { level: 'idle', text: 'No sync yet' };
    const latest = runsForCity[0];
    const minutesAgo = Math.round((Date.now() - latest.ranAt) / 60000);
    const agoText = minutesAgo < 60 ? `${minutesAgo}m ago` : `${Math.round(minutesAgo / 60)}h ago`;
    if (latest.errors.length > 0) return { level: 'error', text: `Sync issue (${agoText})` };
    if (minutesAgo <= 60) return { level: 'ok', text: `Synced ${agoText}` };
    return { level: 'stale', text: `Stale - last synced ${agoText}` };
  }

  // ONE button, one meaning: in a browser that can read local files
  // (Chrome/Edge), clicking this asks for file access once (if not already
  // granted) and, from that point on, keeps re-syncing itself every 5
  // minutes automatically - no second "auto-sync" button needed, since
  // nobody would ever want a one-time-only sync instead of an ongoing one.
  // Falls back to nudging an already-running separate background agent only
  // on browsers that can't read local files directly at all.
  async function handleSyncNow(city) {
    if (!supportsFileSystemAccess()) {
      setSyncNowCity(city);
      setSyncNowMessageByCity((prev) => ({ ...prev, [city]: null }));
      try {
        await apiFetch('/admin/tardy/sync-now', { method: 'POST', body: JSON.stringify({ office: city }) });
        setSyncNowMessageByCity((prev) => ({
          ...prev,
          [city]: "This browser can't read local files directly - sync requested from the background agent instead, if one is running.",
        }));
      } catch (err) {
        setSyncNowMessageByCity((prev) => ({ ...prev, [city]: err.message }));
      } finally {
        setSyncNowCity(null);
      }
      return;
    }

    if (autoSyncCities.has(city)) return; // already running - nothing to do
    setSyncNowCity(city);
    setAutoSyncCities((prev) => new Set(prev).add(city));
    try {
      startAutoSync(city, apiFetch, (r) => {
        // AbortError only ever happens on the very first attempt (later
        // cycles never re-open the picker - see localZkbioSync.js's
        // firstRun flag) - it means HR closed the folder picker without
        // choosing anything, not a real failure. Don't leave the UI stuck
        // showing "auto-syncing" for a connection that never actually
        // completed - revert to a plain, retryable "Sync Now" button.
        if (!r.ok && r.error.name === 'AbortError') {
          handleStopSync(city);
          setSyncNowMessageByCity((prev) => ({ ...prev, [city]: null }));
          setSyncNowCity(null);
          return;
        }
        setSyncNowMessageByCity((prev) => ({
          ...prev,
          [city]: r.ok
            ? `Synced ${r.result.recordsSynced} record(s) - last at ${new Date().toLocaleTimeString()}`
            : r.message || r.error.message,
        }));
        if (r.ok) load();
        setSyncNowCity(null);
      });
    } catch (err) {
      setAutoSyncCities((prev) => {
        const next = new Set(prev);
        next.delete(city);
        return next;
      });
      setSyncNowMessageByCity((prev) => ({ ...prev, [city]: err.message }));
      setSyncNowCity(null);
    }
  }

  async function handleGeneratePairingCode(city) {
    setPairingCity(city);
    setPairErrorByCity((prev) => ({ ...prev, [city]: null }));
    try {
      const result = await apiFetch(`/admin/offices/${city}/tardy-sync-key/regenerate`, { method: 'POST' });
      setPairInfoByCity((prev) => ({ ...prev, [city]: { code: result.pairingCode, expiresAt: result.pairingCodeExpiresAt } }));
      loadSyncStatus();
    } catch (err) {
      setPairErrorByCity((prev) => ({ ...prev, [city]: err.message }));
    } finally {
      setPairingCity(null);
    }
  }

  function load() {
    setLoading(true);
    setError(null);
    const query = `?${monthsQueryParam(months)}${hasOfficeChoice && city ? `&city=${encodeURIComponent(city)}` : ''}`;
    Promise.all([
      apiFetch(`/admin/tardy/summary${query}`),
      apiFetch(`/admin/tardy/sync-health${hasOfficeChoice && city ? `?city=${encodeURIComponent(city)}` : ''}`),
    ])
      .then(([summaryData, healthData]) => {
        setSummary(summaryData.summary);
        setSyncRuns(healthData.runs);
      })
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
  }

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(load, [city, months.join(',')]); // stable string dep - `months` is a new array reference every render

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
    setError(null);
    try {
      const query = `?${monthsQueryParam(months)}${hasOfficeChoice && city ? `&city=${encodeURIComponent(city)}` : ''}`;
      const { blob, filename } = await apiDownload(`/admin/tardy/export${query}`);
      saveBlob(blob, filename);
    } catch (err) {
      setError(err.message);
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
        `Permanently delete ALL tardy records for ${officeLabel}, ${months.join(', ')} (${summary.length} employee${summary.length === 1 ? '' : 's'})? This cannot be undone.`
      )
    )
      return;
    setDeletingAll(true);
    setError(null);
    try {
      const query = `?${monthsQueryParam(months)}${hasOfficeChoice && city ? `&city=${encodeURIComponent(city)}` : ''}`;
      await apiFetch(`/admin/tardy/records/all${query}`, { method: 'DELETE' });
      load();
    } catch (err) {
      setError(err.message);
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
    setError(null);
    try {
      await apiFetch('/admin/tardy/points-overrides', {
        method: 'POST',
        body: JSON.stringify({ office: row.office, employeeId: row.employeeId, month: months[0], overridePoints: newPoints }),
      });
      load();
    } catch (err) {
      setError(err.message);
    }
  }

  async function clearPointsOverride(row) {
    setError(null);
    try {
      await apiFetch('/admin/tardy/points-overrides', {
        method: 'DELETE',
        body: JSON.stringify({ office: row.office, employeeId: row.employeeId, month: months[0] }),
      });
      load();
    } catch (err) {
      setError(err.message);
    }
  }

  // Single-day manual override - per explicit instruction, HR can directly
  // edit ONE specific late day's points (e.g. that late arrival was
  // individually approved), right in the expanded late-days list, instead
  // of overriding the whole month's total.
  async function saveDailyPointsOverride(row, workDate, newPoints) {
    setError(null);
    try {
      await apiFetch('/admin/tardy/daily-points-overrides', {
        method: 'POST',
        body: JSON.stringify({ office: row.office, employeeId: row.employeeId, workDate, overridePoints: newPoints }),
      });
      load();
    } catch (err) {
      setError(err.message);
    }
  }

  async function clearDailyPointsOverride(row, workDate) {
    setError(null);
    try {
      await apiFetch('/admin/tardy/daily-points-overrides', {
        method: 'DELETE',
        body: JSON.stringify({ office: row.office, employeeId: row.employeeId, workDate }),
      });
      load();
    } catch (err) {
      setError(err.message);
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
        body: JSON.stringify({ office: row.office, employeeId: row.employeeId, month: months[0], flagged: editFlagged, notes: editNotes }),
      });
      setEditingKey(null);
      load();
    } catch (err) {
      setError(err.message);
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
        `Permanently delete ${row.employeeName || row.employeeId}'s tardy records for ${months.join(', ')}? This cannot be undone.`
      )
    )
      return;
    try {
      await apiFetch('/admin/tardy/records', {
        method: 'DELETE',
        body: JSON.stringify({ office: row.office, employeeId: row.employeeId, month: months }),
      });
      load();
    } catch (err) {
      setError(err.message);
    }
  }

  const runsWithGaps = syncRuns.filter((r) => r.errors.length > 0);

  return (
    <>
      {statusCities.length > 0 && (
        <div className="card">
          <h2 style={{ margin: 0 }}>Sync Agent Status</h2>
          <p className="muted" style={{ margin: '4px 0 12px' }}>
            Whether {statusCities.length > 1 ? 'each office\'s' : `${statusCities[0]}'s`} local sync agent is actively
            pushing attendance data.
          </p>
          {statusCities.map((cityName) => {
            const officeEntry = officesForSync.find((o) => o.city === cityName);
            const status = syncStatusFor(cityName, isAdmin, !!officeEntry?.tardySyncApiKey);
            const badgeClass = status.level === 'ok' ? 'success' : status.level === 'error' ? 'error' : 'neutral';
            const icon = status.level === 'ok' ? '🟢' : status.level === 'error' ? '🔴' : status.level === 'stale' ? '🟡' : '⚪';
            return (
              <div key={cityName} style={{ marginBottom: 10 }}>
                <div className="button-row" style={{ marginTop: 0, alignItems: 'center' }}>
                  <strong style={{ minWidth: 100 }}>{cityName}</strong>
                  <span className={`badge ${badgeClass}`}>{icon} {status.text}</span>
                  {/* Only root admin can regenerate a key (backend requireAdmin) - HR/
                      restricted_admin just see the light, never this button. */}
                  {isAdmin && status.level === 'none' && (
                    <button className="secondary" onClick={() => handleGeneratePairingCode(cityName)} disabled={pairingCity === cityName}>
                      {pairingCity === cityName ? 'Generating…' : 'Connect This Office'}
                    </button>
                  )}
                  {/* ONE button. In a browser that can read local files
                      directly (Chrome/Edge): first click asks HR to pick the
                      TimeNet.db file itself, once - confirmed the real
                      export always lands at the same filename/location
                      (ZKBio updates it in place), so what's remembered is a
                      pointer to that location, not a frozen snapshot: every
                      sync re-reads whatever is CURRENTLY there. Once
                      running, this becomes a status + Stop control instead
                      of a clickable button. Falls back to nudging an
                      already-paired background agent only on browsers that
                      can't do this at all. */}
                  {autoSyncCities.has(cityName) ? (
                    <span className="badge success" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      🟢 Auto-syncing (every 5 min)
                      <button className="secondary" style={{ padding: '2px 8px', fontSize: 11 }} onClick={() => handleStopSync(cityName)}>
                        Stop
                      </button>
                    </span>
                  ) : (
                    (supportsFileSystemAccess() || status.level !== 'none') && (
                      <button
                        className="secondary"
                        title={
                          supportsFileSystemAccess()
                            ? 'Pick the TimeNet.db file (once) - it then keeps re-reading that same file automatically every 5 minutes, always picking up whatever is currently saved there.'
                            : "Ask this office's sync agent to run early instead of waiting for its normal interval"
                        }
                        onClick={() => handleSyncNow(cityName)}
                        disabled={syncNowCity === cityName}
                      >
                        {syncNowCity === cityName ? 'Syncing…' : '🔄 Sync Now'}
                      </button>
                    )
                  )}
                </div>
                {syncNowMessageByCity[cityName] && (
                  <p className="status-line" style={{ margin: '4px 0 0' }}>{syncNowMessageByCity[cityName]}</p>
                )}
                {pairErrorByCity[cityName] && <p className="status-line error">{pairErrorByCity[cityName]}</p>}
                {pairInfoByCity[cityName] && (
                  <div className="status-line success" style={{ display: 'block' }}>
                    <div>
                      Pairing code: <strong style={{ fontSize: '1.05em', letterSpacing: '0.06em' }}>
                        {pairInfoByCity[cityName].code.slice(0, 4)}-{pairInfoByCity[cityName].code.slice(4)}
                      </strong>
                    </div>
                    <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                      Expires at {new Date(pairInfoByCity[cityName].expiresAt).toLocaleTimeString()}. On the {cityName}
                      office's sync agent PC, inside the aimstech-tardy-sync-agent folder, run:
                    </div>
                    <code style={{ display: 'block', marginTop: 4, fontSize: 12 }}>
                      npm run pair -- {pairInfoByCity[cityName].code}
                    </code>
                    <div className="muted" style={{ fontSize: 11, marginTop: 4 }}>
                      One-time setup only - once connected, this office just shows a status light from here on.
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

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
        <h2 style={{ margin: 0 }}>Day Override (rainy day, etc.)</h2>
        <p className="muted" style={{ margin: '4px 0 12px' }}>
          For one specific office+day, waives tardy points for anyone who punches in AT OR BEFORE the grace time you
          set - arrivals after it still score normally, even on an overridden day. Takes effect immediately.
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
                      No attendance data synced for {months.length > 1 ? 'these months' : 'this month'} yet.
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
                          {row.lateInstances > 0 ? (
                            <button
                              className="secondary"
                              style={{ fontSize: 12.5, padding: '2px 8px' }}
                              onClick={() => setExpandedKey(isExpanded ? null : key)}
                              title="Show the exact dates and times"
                            >
                              {row.lateInstances} {isExpanded ? '▲' : '▼'}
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
                              {months.length > 1 && (
                                <span className="muted" style={{ fontSize: 11 }}>Editing the flag/note for {months[0]} only</span>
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
                            title={`Permanently delete this employee's tardy records for ${months.join(', ')}`}
                            onClick={() => deleteRow(row)}
                          >
                            <Icon name="trash" size={15} />
                          </button>
                        </td>
                      </tr>
                      {isExpanded && (
                        <tr key={`${key}-detail`}>
                          <td colSpan={hasOfficeChoice ? 10 : 9} style={{ background: 'var(--accent-soft)', padding: '10px 16px' }}>
                            <strong style={{ fontSize: 12.5 }}>Late dates for {row.employeeName || row.employeeId}:</strong>
                            <table style={{ marginTop: 6, fontSize: 12.5 }}>
                              <thead>
                                <tr>
                                  <th>Date</th>
                                  <th>Scheduled Start</th>
                                  <th>Actual Arrival</th>
                                  <th>Minutes Late</th>
                                  <th>Points</th>
                                </tr>
                              </thead>
                              <tbody>
                                {(row.lateDays || []).map((d) => (
                                  <tr key={d.workDate}>
                                    <td>{d.workDate}</td>
                                    <td>{d.scheduledStartTime}</td>
                                    <td>{d.actualPunchTime}</td>
                                    <td>{d.minutesLate}</td>
                                    <td>
                                      <PointsCell
                                        value={d.points}
                                        overridden={d.dailyOverridden}
                                        onCommit={(v) => saveDailyPointsOverride(row, d.workDate, v)}
                                        onClear={() => clearDailyPointsOverride(row, d.workDate)}
                                      />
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
