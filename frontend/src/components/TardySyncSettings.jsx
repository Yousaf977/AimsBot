import { useEffect, useState } from 'react';
import { apiFetch } from '../api.js';
import { supportsFileSystemAccess, startAutoSync, stopAutoSync, resumeAutoSyncOnLoad } from '../localZkbioSync.js';

const CITIES = ['Faisalabad', 'Lahore', 'Islamabad'];

// Moved out of the Tardy Points tab (formerly TardyReport.jsx) into Admin
// Settings per explicit instruction - HR shouldn't be able to reach the
// sync-agent "Sync Now"/file-upload controls just by opening Tardy Points to
// view their own office's points. Living under Admin Settings instead means
// access is governed by the same Assign Roles permission system as every
// other settings section (see App.jsx GRANTABLE_SECTIONS/RolesManager.jsx) -
// a restricted_admin account can be granted this section specifically, and
// (since restricted_admin accounts are already scoped to their own assigned
// offices) that naturally limits them to Sync Now-ing only their own
// office's agent, without needing any new office-specific permission plumbing.
//
// Sync agent status is visible to every role that can reach this section at
// all (root admin sees all offices, restricted_admin sees only their own),
// scoped automatically the same way /tardy/summary already is
// (resolveOfficeScopeFor server-side - an office login always gets back
// only its own office's runs no matter what). A pairing code/"Connect"
// button only ever appears for root admin (matches the backend's
// requireAdmin on the regenerate route) on an office that isn't connected
// yet; once connected, the code disappears for good unless the key is ever
// regenerated.
export default function TardySyncSettings({ session }) {
  const isAdmin = session?.role === 'admin';
  const isRestrictedAdmin = session?.role === 'restricted_admin';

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

  // eslint-disable-next-line react-hooks/exhaustive-deps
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

  if (statusCities.length === 0) {
    return <p className="muted">No office assigned to this account yet.</p>;
  }

  return (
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
  );
}
