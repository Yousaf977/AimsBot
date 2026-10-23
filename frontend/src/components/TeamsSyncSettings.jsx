import { useEffect, useState } from 'react';
import { apiFetch } from '../api.js';

const CITIES = ['Faisalabad', 'Lahore', 'Islamabad'];

// Mirrors backend/src/services/tardyPolicy.js DAY_CLASSIFICATIONS exactly
// (same keys/order as TardyReport.jsx's own copy) - what HR picks when
// manually resolving a queued item below.
const DAY_CLASSIFICATIONS = [
  { key: 'informed_late', label: 'Informed Late' },
  { key: 'uninformed_late', label: 'Uninformed Late' },
  { key: 'informed_absent', label: 'Informed Absent' },
  { key: 'uninformed_absent', label: 'Uninformed Absent' },
  { key: 'approved_leave', label: 'Approved Leave' },
  { key: 'unapproved_leave', label: 'Unapproved Leave' },
];

// Reads each mapped Microsoft Teams department channel automatically (no
// per-person Teams login - one Azure AD app registration, set up once by a
// root admin below, covers the whole company from then on - see
// docs/TEAMS_SYNC_SETUP.md) and turns "who's late/absent today" messages
// into the same tardy classifications the Tardy Points dropdown uses,
// either applying them straight away (high AI confidence) or leaving them
// in the "Needs Review" queue further down for a person to confirm.
export default function TeamsSyncSettings({ session }) {
  const isAdmin = session?.role === 'admin';

  const [config, setConfig] = useState(null);
  const [tenantId, setTenantId] = useState('');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);
  const [configError, setConfigError] = useState(null);

  const [mappings, setMappings] = useState([]);
  const [runs, setRuns] = useState([]);
  const [reviews, setReviews] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState(null);

  // Add-mapping form
  const [teams, setTeams] = useState([]);
  const [loadingTeams, setLoadingTeams] = useState(false);
  const [selectedTeamId, setSelectedTeamId] = useState('');
  const [channels, setChannels] = useState([]);
  const [loadingChannels, setLoadingChannels] = useState(false);
  const [selectedChannelId, setSelectedChannelId] = useState('');
  const [mappingOffice, setMappingOffice] = useState('');
  const [addingMapping, setAddingMapping] = useState(false);
  const [discoverError, setDiscoverError] = useState(null);

  const [resolvingId, setResolvingId] = useState(null);
  const [resolveForm, setResolveForm] = useState({});

  // Manual paste-in - works today, with zero Azure/Microsoft 365 admin
  // involvement, using the exact same AI parser the automatic channel sync
  // uses (see services/teamsSync.js parseManualMessage). Useful for testing
  // accuracy against real messages before Graph API access exists, and as a
  // permanent fallback if it never does.
  const officeChoices = session?.role === 'restricted_admin' ? session.offices : session?.role === 'office' ? [session.office] : CITIES;
  const [manualOffice, setManualOffice] = useState(officeChoices[0] || '');
  const [manualDate, setManualDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [manualText, setManualText] = useState('');
  const [manualParsing, setManualParsing] = useState(false);
  const [manualResult, setManualResult] = useState(null);
  const [manualError, setManualError] = useState(null);

  function load() {
    setLoading(true);
    setError(null);
    const calls = [apiFetch('/admin/teams-sync/mappings'), apiFetch('/admin/teams-sync/sync-health'), apiFetch('/admin/teams-sync/reviews')];
    if (isAdmin) calls.push(apiFetch('/admin/teams-sync/config'));
    Promise.all(calls)
      .then(([mappingsData, healthData, reviewsData, configData]) => {
        setMappings(mappingsData.mappings);
        setRuns(healthData.runs);
        setReviews(reviewsData.reviews);
        if (configData) {
          setConfig(configData);
          setTenantId(configData.tenantId || '');
          setClientId(configData.clientId || '');
          setEnabled(configData.enabled);
        }
      })
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
  }

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(load, []);

  async function handleSaveConfig(e) {
    e.preventDefault();
    setSavingConfig(true);
    setConfigError(null);
    try {
      await apiFetch('/admin/teams-sync/config', {
        method: 'PUT',
        body: JSON.stringify({ tenantId: tenantId.trim(), clientId: clientId.trim(), clientSecret: clientSecret.trim() || undefined, enabled }),
      });
      setClientSecret(''); // never keep the typed secret in memory/on screen longer than needed
      load();
    } catch (err) {
      setConfigError(err.message);
    } finally {
      setSavingConfig(false);
    }
  }

  async function handleLoadTeams() {
    setLoadingTeams(true);
    setDiscoverError(null);
    setTeams([]);
    setChannels([]);
    setSelectedTeamId('');
    setSelectedChannelId('');
    try {
      const data = await apiFetch('/admin/teams-sync/discover/teams');
      setTeams(data.teams);
    } catch (err) {
      setDiscoverError(err.message);
    } finally {
      setLoadingTeams(false);
    }
  }

  async function handleSelectTeam(teamId) {
    setSelectedTeamId(teamId);
    setSelectedChannelId('');
    setChannels([]);
    if (!teamId) return;
    setLoadingChannels(true);
    setDiscoverError(null);
    try {
      const data = await apiFetch(`/admin/teams-sync/discover/channels?teamId=${encodeURIComponent(teamId)}`);
      setChannels(data.channels);
    } catch (err) {
      setDiscoverError(err.message);
    } finally {
      setLoadingChannels(false);
    }
  }

  async function handleAddMapping(e) {
    e.preventDefault();
    if (!selectedTeamId || !selectedChannelId || !mappingOffice) return;
    setAddingMapping(true);
    setDiscoverError(null);
    try {
      const team = teams.find((t) => t.id === selectedTeamId);
      const channel = channels.find((c) => c.id === selectedChannelId);
      await apiFetch('/admin/teams-sync/mappings', {
        method: 'POST',
        body: JSON.stringify({ teamId: selectedTeamId, teamName: team?.name, channelId: selectedChannelId, channelName: channel?.name, office: mappingOffice }),
      });
      setSelectedTeamId('');
      setSelectedChannelId('');
      setChannels([]);
      setMappingOffice('');
      load();
    } catch (err) {
      setDiscoverError(err.message);
    } finally {
      setAddingMapping(false);
    }
  }

  async function handleRemoveMapping(channelId) {
    if (!window.confirm('Stop reading this Teams channel? Already-applied classifications are not undone.')) return;
    await apiFetch(`/admin/teams-sync/mappings/${encodeURIComponent(channelId)}`, { method: 'DELETE' });
    load();
  }

  async function handleSyncNow() {
    setSyncing(true);
    setSyncMessage(null);
    try {
      const r = await apiFetch('/admin/teams-sync/sync-now', { method: 'POST' });
      setSyncMessage(`Scanned ${r.scanned} new message(s) - ${r.applied} applied automatically, ${r.review} sent to Needs Review.${r.errors.length ? ` (${r.errors.length} channel error(s))` : ''}`);
      load();
    } catch (err) {
      setSyncMessage(err.message);
    } finally {
      setSyncing(false);
    }
  }

  function startResolve(review) {
    setResolvingId(review.id);
    setResolveForm({
      employeeId: review.aiEmployeeIdGuess || '',
      employeeName: review.aiNameGuess || '',
      workDate: review.aiDateGuess || '',
      classification: review.aiClassificationGuess || '',
    });
  }

  async function handleResolve(id) {
    try {
      await apiFetch(`/admin/teams-sync/reviews/${id}/resolve`, { method: 'POST', body: JSON.stringify(resolveForm) });
      setResolvingId(null);
      load();
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleDismiss(id) {
    await apiFetch(`/admin/teams-sync/reviews/${id}/dismiss`, { method: 'POST' });
    load();
  }

  async function handleParseManual(e) {
    e.preventDefault();
    setManualParsing(true);
    setManualError(null);
    setManualResult(null);
    try {
      const r = await apiFetch('/admin/teams-sync/parse-manual', {
        method: 'POST',
        body: JSON.stringify({ office: manualOffice, text: manualText, messageDate: manualDate }),
      });
      setManualResult(r);
      setManualText('');
      load();
    } catch (err) {
      setManualError(err.message);
    } finally {
      setManualParsing(false);
    }
  }

  if (loading) return <p className="muted">Loading…</p>;

  return (
    <div className="card">
      <h2 style={{ margin: 0 }}>Teams Attendance Sync</h2>
      <p className="muted" style={{ margin: '4px 0 12px' }}>
        Reads each mapped Microsoft Teams department channel automatically and turns "who's late/absent today"
        messages into Tardy Points classifications - nobody has to log in to Teams for this to keep working, it
        just runs in the background every 10 minutes once set up below.
      </p>
      {error && <p className="status-line error">{error}</p>}

      {isAdmin && (
        <div style={{ marginBottom: 20, paddingBottom: 16, borderBottom: '1px solid var(--border)' }}>
          <h3 style={{ margin: '0 0 8px' }}>Azure AD App (one-time setup)</h3>
          <p className="muted" style={{ fontSize: 12.5, margin: '0 0 8px' }}>
            Your Microsoft 365 admin registers ONE app in Azure AD and pastes its details here - see
            docs/TEAMS_SYNC_SETUP.md for the exact steps. This never requires any individual person to sign in to
            Teams; once saved and switched on, every mapped channel below is read automatically from then on.
          </p>
          <form onSubmit={handleSaveConfig} style={{ display: 'flex', flexDirection: 'column', gap: 8, maxWidth: 420 }}>
            <label>
              Tenant ID
              <input value={tenantId} onChange={(e) => setTenantId(e.target.value)} placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" />
            </label>
            <label>
              Client (Application) ID
              <input value={clientId} onChange={(e) => setClientId(e.target.value)} placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" />
            </label>
            <label>
              Client Secret {config?.hasSecret && <span className="muted">(already set - leave blank to keep it)</span>}
              <input type="password" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} placeholder={config?.hasSecret ? '••••••••' : ''} />
            </label>
            <label className="checkbox-row">
              <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
              Enabled - poll every 10 minutes automatically
            </label>
            {configError && <p className="status-line error">{configError}</p>}
            <button type="submit" disabled={savingConfig} style={{ alignSelf: 'flex-start' }}>
              {savingConfig ? 'Saving…' : 'Save'}
            </button>
          </form>
        </div>
      )}

      <div style={{ marginBottom: 20, paddingBottom: 16, borderBottom: '1px solid var(--border)' }}>
        <h3 style={{ margin: '0 0 8px' }}>Paste a Teams Message</h3>
        <p className="muted" style={{ fontSize: 12.5, margin: '0 0 8px' }}>
          Works right now with no Azure/Microsoft 365 setup at all - copy the exact text of a department's
          attendance message from Teams and paste it below. Runs through the exact same AI as the automatic
          channel sync above, so it's also the best way to check accuracy before setting that up.
        </p>
        <form onSubmit={handleParseManual} style={{ display: 'flex', flexDirection: 'column', gap: 8, maxWidth: 520 }}>
          <div style={{ display: 'flex', gap: 8 }}>
            <select value={manualOffice} onChange={(e) => setManualOffice(e.target.value)}>
              {officeChoices.map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
            <input type="date" value={manualDate} onChange={(e) => setManualDate(e.target.value)} title="Date this message is reporting for" />
          </div>
          <textarea
            rows={4}
            value={manualText}
            onChange={(e) => setManualText(e.target.value)}
            placeholder="e.g. Ali Akbar called in sick, informed absent. Abu Bakar came in at 11, didn't tell anyone beforehand."
          />
          {manualError && <p className="status-line error">{manualError}</p>}
          {manualResult && (
            <p className="status-line success">
              Found {manualResult.entriesFound} {manualResult.entriesFound === 1 ? 'entry' : 'entries'} - {manualResult.applied} applied automatically, {manualResult.review} sent to Needs Review below.
            </p>
          )}
          <button type="submit" disabled={manualParsing || !manualText.trim()} style={{ alignSelf: 'flex-start' }}>
            {manualParsing ? 'Parsing…' : 'Parse & Apply'}
          </button>
        </form>
      </div>

      <div style={{ marginBottom: 20, paddingBottom: 16, borderBottom: '1px solid var(--border)' }}>
        <h3 style={{ margin: '0 0 8px' }}>Mapped Channels</h3>
        {mappings.length === 0 && <p className="muted">No channels mapped yet.</p>}
        {mappings.map((m) => (
          <div key={m.channelId} className="button-row" style={{ marginTop: 0, alignItems: 'center' }}>
            <span><strong>{m.office}</strong> ← {m.teamName || m.teamId} / {m.channelName || m.channelId}</span>
            <button className="secondary" style={{ color: 'var(--danger)' }} onClick={() => handleRemoveMapping(m.channelId)}>
              Remove
            </button>
          </div>
        ))}

        <h4 style={{ margin: '14px 0 6px' }}>Add a channel</h4>
        <button className="secondary" onClick={handleLoadTeams} disabled={loadingTeams}>
          {loadingTeams ? 'Loading teams…' : teams.length ? 'Reload Teams list' : 'Load Teams list'}
        </button>
        {discoverError && <p className="status-line error">{discoverError}</p>}
        {teams.length > 0 && (
          <form onSubmit={handleAddMapping} style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 8 }}>
            <select value={selectedTeamId} onChange={(e) => handleSelectTeam(e.target.value)}>
              <option value="">Select a Team…</option>
              {teams.map((t) => (
                <option key={t.id} value={t.id}>{t.name}</option>
              ))}
            </select>
            <select value={selectedChannelId} onChange={(e) => setSelectedChannelId(e.target.value)} disabled={!selectedTeamId || loadingChannels}>
              <option value="">{loadingChannels ? 'Loading channels…' : 'Select a Channel…'}</option>
              {channels.map((c) => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </select>
            <select value={mappingOffice} onChange={(e) => setMappingOffice(e.target.value)}>
              <option value="">Office this channel belongs to…</option>
              {(session?.role === 'restricted_admin' ? session.offices : CITIES).map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
            <button type="submit" disabled={!selectedTeamId || !selectedChannelId || !mappingOffice || addingMapping}>
              {addingMapping ? 'Adding…' : 'Add'}
            </button>
          </form>
        )}
      </div>

      <div style={{ marginBottom: 20, paddingBottom: 16, borderBottom: '1px solid var(--border)' }}>
        <div className="button-row" style={{ marginTop: 0, alignItems: 'center' }}>
          <h3 style={{ margin: 0 }}>Sync Health</h3>
          <button className="secondary" onClick={handleSyncNow} disabled={syncing}>
            {syncing ? 'Syncing…' : '🔄 Sync Now'}
          </button>
        </div>
        {syncMessage && <p className="status-line" style={{ margin: '4px 0 0' }}>{syncMessage}</p>}
        {runs.length === 0 && <p className="muted">No sync runs yet.</p>}
        {runs.slice(0, 5).map((r) => (
          <p key={r.id} className="muted" style={{ fontSize: 12.5, margin: '4px 0' }}>
            {new Date(r.ranAt).toLocaleString()} - scanned {r.messagesScanned}, applied {r.appliedCount}, queued {r.reviewCount}
            {r.errors.length > 0 && <span className="status-line error" style={{ display: 'inline' }}> - {r.errors.join('; ')}</span>}
          </p>
        ))}
      </div>

      <div>
        <h3 style={{ margin: '0 0 8px' }}>Needs Review ({reviews.length})</h3>
        <p className="muted" style={{ fontSize: 12.5, margin: '0 0 10px' }}>
          Messages the AI couldn't confidently turn into an exact employee + day + reason on its own - confirm or
          correct each one below, or dismiss it if it wasn't actually about attendance.
        </p>
        {reviews.length === 0 && <p className="muted">Nothing waiting for review.</p>}
        {reviews.map((r) => (
          <div key={r.id} style={{ marginBottom: 12, padding: 10, border: '1px solid var(--border)', borderRadius: 8 }}>
            <div className="muted" style={{ fontSize: 11 }}>{r.office} · {r.channelName} · {r.messageFrom} · {new Date(r.messageAt).toLocaleString()}</div>
            <div style={{ margin: '4px 0 8px' }}>{r.messageText}</div>
            {resolvingId === r.id ? (
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <input
                  placeholder="Employee ID"
                  value={resolveForm.employeeId}
                  onChange={(e) => setResolveForm((f) => ({ ...f, employeeId: e.target.value }))}
                  style={{ width: 110 }}
                />
                <input
                  placeholder="Name (optional)"
                  value={resolveForm.employeeName}
                  onChange={(e) => setResolveForm((f) => ({ ...f, employeeName: e.target.value }))}
                  style={{ width: 140 }}
                />
                <input
                  type="date"
                  value={resolveForm.workDate}
                  onChange={(e) => setResolveForm((f) => ({ ...f, workDate: e.target.value }))}
                />
                <select value={resolveForm.classification} onChange={(e) => setResolveForm((f) => ({ ...f, classification: e.target.value }))}>
                  <option value="">Classification…</option>
                  {DAY_CLASSIFICATIONS.map((c) => (
                    <option key={c.key} value={c.key}>{c.label}</option>
                  ))}
                </select>
                <button onClick={() => handleResolve(r.id)} disabled={!resolveForm.employeeId || !resolveForm.workDate || !resolveForm.classification}>
                  Apply
                </button>
                <button className="secondary" onClick={() => setResolvingId(null)}>Cancel</button>
              </div>
            ) : (
              <div className="button-row" style={{ marginTop: 0 }}>
                <span className="muted" style={{ fontSize: 12 }}>
                  AI guess: {r.aiNameGuess || '?'} {r.aiEmployeeIdGuess ? `(${r.aiEmployeeIdGuess})` : '(no match)'} ·{' '}
                  {r.aiClassificationGuess || 'unclear'} · {r.aiDateGuess} · confidence {r.aiConfidence != null ? Math.round(r.aiConfidence * 100) : 0}%
                </span>
                <button onClick={() => startResolve(r)}>Resolve</button>
                <button className="secondary" onClick={() => handleDismiss(r.id)}>Dismiss</button>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
