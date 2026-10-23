import { useEffect, useState } from 'react';
import { apiFetch, apiDownload, saveBlob } from '../api.js';
import { OUTCOME_OPTIONS } from '../outcomeOptions.js';
import { REMARK_OPTIONS } from '../remarkOptions.js';

const CITIES = ['Faisalabad', 'Lahore', 'Islamabad'];

// A deliberately cut-down view of Leads/Scheduled Interviews - per explicit
// instruction, just Name + Phone + the same Interview Outcome dropdown
// those two tabs already have + a free-text Remark, for a role that only
// needs to update candidates' status/notes and shouldn't be handed every
// other column (CV link, job applied for, delete, etc.) those fuller tabs
// show. Shows EVERY candidate, scheduled or not (unlike Scheduled
// Interviews, which only lists ones with a date set) - reuses the exact
// same GET /admin/leads data Leads itself shows, just rendered narrower.
//
// Gated on its own 'outcomeTracker' section (see App.jsx OFFICE_NAV_ITEMS/
// ADMIN_NAV_ITEMS/GRANTABLE_SECTIONS/HR_GRANTABLE_SECTIONS, all of which
// derive this tab's checkbox automatically) - granting or revoking it later
// is purely an Assign Roles checkbox, never a code change, same as every
// other section in this app.
export default function OutcomeTracker({ session }) {
  const isAdmin = session?.role === 'admin';
  const isRestrictedAdmin = session?.role === 'restricted_admin';
  const hasOfficeChoice = isAdmin || isRestrictedAdmin;
  const officeChoices = isAdmin ? CITIES : session?.offices || [];

  const [city, setCity] = useState('');
  const [leads, setLeads] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  // 'all' | 'unscheduled' | 'scheduled' - per explicit instruction, lets
  // whoever's making calls pull up just the candidates nobody's scheduled
  // yet (no interview_date on file), both on screen and in the Excel
  // download right below it, instead of wading through everyone.
  const [filterMode, setFilterMode] = useState('all');
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState(null);

  // Which row's Remark box is mid-edit (typing a custom remark) - at most
  // one at a time, keyed by lead id.
  const [editingRemarkId, setEditingRemarkId] = useState(null);
  const [remarkDraft, setRemarkDraft] = useState('');

  useEffect(() => {
    let cancelled = false;
    function load(isFirstLoad) {
      if (isFirstLoad) setLoading(true);
      // Deduped server-side: one row per real candidate, even if they applied
      // to more than one city or their number is stored in different formats.
      const query = hasOfficeChoice && city ? `?city=${encodeURIComponent(city)}` : '';
      apiFetch(`/admin/outcome-candidates${query}`)
        .then((data) => {
          if (cancelled) return;
          setLeads(data.leads);
          setError(null);
        })
        .catch((err) => !cancelled && setError(err.message))
        .finally(() => !cancelled && isFirstLoad && setLoading(false));
    }
    load(true);
    // Polled, same as Leads/Scheduled Interviews - an outcome set from
    // another tab/another logged-in person shows up here within 5s too.
    const id = setInterval(() => load(false), 5000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [city, hasOfficeChoice]);

  async function setOutcome(lead, outcomes) {
    try {
      await apiFetch(`/admin/leads/${lead.id}/interview-outcome`, { method: 'PATCH', body: JSON.stringify({ outcomes: outcomes || null }) });
      const storedOutcomes = outcomes ? JSON.stringify(outcomes) : null;
      setLeads((prev) => prev.map((l) => (l.id === lead.id ? { ...l, interview_outcome: storedOutcomes } : l)));
    } catch (err) {
      setError(err.message);
    }
  }

  async function saveRemark(leadId, remark) {
    try {
      await apiFetch(`/admin/leads/${leadId}/remark`, { method: 'PATCH', body: JSON.stringify({ remark: remark || null }) });
      setLeads((prev) => prev.map((l) => (l.id === leadId ? { ...l, hr_remark: remark || null } : l)));
    } catch (err) {
      setError(err.message);
    }
  }

  function startCustomRemark(lead) {
    setEditingRemarkId(lead.id);
    setRemarkDraft(lead.hr_remark || '');
  }

  async function commitCustomRemark(leadId) {
    await saveRemark(leadId, remarkDraft.trim());
    setEditingRemarkId(null);
    setRemarkDraft('');
  }

  // Client-side - the table/list we already have is always "every lead in
  // scope" (city-filtered server-side, nothing else), so narrowing by
  // scheduled/unscheduled doesn't need its own round trip.
  const filteredLeads = leads.filter((l) => {
    if (filterMode === 'unscheduled') return !l.interview_date;
    if (filterMode === 'scheduled') return !!l.interview_date;
    return true;
  });

  // Downloads exactly what's currently filtered/shown - "All" downloads
  // every lead (same as Leads tab's own export), "Unscheduled only"/
  // "Scheduled only" hand the backend that same filter so the file matches
  // the screen exactly instead of re-filtering a client-side blob.
  async function handleDownload() {
    setDownloading(true);
    setDownloadError(null);
    try {
      const params = new URLSearchParams();
      if (filterMode !== 'all') params.set('filter', filterMode);
      if (hasOfficeChoice && city) params.set('city', city);
      const qs = params.toString();
      const { blob, filename } = await apiDownload(`/admin/interviews/export${qs ? `?${qs}` : ''}`);
      saveBlob(blob, filename);
    } catch (err) {
      setDownloadError(err.message);
    } finally {
      setDownloading(false);
    }
  }

  if (loading) return <p className="muted">Loading…</p>;

  return (
    <div className="card">
      <div className="button-row" style={{ marginTop: 0, alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}>
        <h2 style={{ margin: 0 }}>Interview Outcomes</h2>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          {hasOfficeChoice && (
            <select value={city} onChange={(e) => setCity(e.target.value)}>
              <option value="">{isAdmin ? 'All cities' : 'All my offices'}</option>
              {officeChoices.map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
          )}
          <select value={filterMode} onChange={(e) => setFilterMode(e.target.value)} title="Filter by whether an interview date has been set">
            <option value="all">All candidates</option>
            <option value="unscheduled">Unscheduled only</option>
            <option value="scheduled">Scheduled only</option>
          </select>
          <button className="secondary" onClick={handleDownload} disabled={downloading}>
            {downloading ? 'Preparing…' : '📊 Download Excel'}
          </button>
        </div>
      </div>
      <p className="muted" style={{ margin: '4px 0 12px' }}>
        Every candidate - scheduled or not yet scheduled - with just the outcome and remark controls. Use
        "Unscheduled only" to pull up (and download) just the candidates nobody's called/scheduled yet. The full
        candidate record (CV, job applied for, etc.) lives in Leads/Scheduled Interviews.
      </p>
      {error && <p className="status-line error">{error}</p>}
      {downloadError && <p className="status-line error">{downloadError}</p>}

      <div style={{ overflowX: 'auto' }}>
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Phone</th>
              <th>Interview Outcome</th>
              <th>Remark</th>
            </tr>
          </thead>
          <tbody>
            {filteredLeads.length === 0 && (
              <tr>
                <td colSpan={4} className="muted">
                  {filterMode === 'unscheduled' ? 'No unscheduled candidates.' : filterMode === 'scheduled' ? 'No scheduled candidates.' : 'No candidates yet.'}
                </td>
              </tr>
            )}
            {filteredLeads.map((lead) => {
              let outcomes = [];
              if (lead.interview_outcome) {
                try {
                  outcomes = JSON.parse(lead.interview_outcome);
                  if (!Array.isArray(outcomes)) outcomes = [lead.interview_outcome];
                } catch {
                  outcomes = [lead.interview_outcome];
                }
              }
              const isEditingRemark = editingRemarkId === lead.id;

              return (
                <tr key={lead.id}>
                  <td>
                    {lead.name}
                    {lead.otherCities?.length > 0 && (
                      <div className="muted" style={{ fontSize: 11 }} title="This candidate also applied in these cities (one row shown)">
                        also: {lead.otherCities.join(', ')}
                      </div>
                    )}
                  </td>
                  <td>
                    <a href={`tel:${lead.phone}`} title="Call this candidate">📞 {lead.phone}</a>
                  </td>
                  <td>
                    <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', alignItems: 'center', minWidth: 200 }}>
                      {outcomes.map((outcomeVal) => {
                        const outcomeLabel = OUTCOME_OPTIONS.find((o) => o.value === outcomeVal)?.label || outcomeVal;
                        return (
                          <div key={outcomeVal} style={{ display: 'flex', alignItems: 'center', gap: 2, background: 'var(--accent-soft)', padding: '2px 4px', borderRadius: 2, fontSize: 11 }}>
                            <span>{outcomeLabel}</span>
                            <button
                              onClick={() => setOutcome(lead, outcomes.filter((o) => o !== outcomeVal).length > 0 ? outcomes.filter((o) => o !== outcomeVal) : null)}
                              style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#888', padding: 0, fontSize: 10 }}
                            >
                              ✕
                            </button>
                          </div>
                        );
                      })}
                      <select
                        onChange={(e) => {
                          const val = e.target.value;
                          if (val && !outcomes.includes(val)) setOutcome(lead, [...outcomes, val]);
                          e.target.value = '';
                        }}
                        style={{ fontSize: 12, padding: '2px 4px', borderRadius: 3 }}
                      >
                        <option value="">+</option>
                        {OUTCOME_OPTIONS.map((o) => (
                          <option key={o.value} value={o.value}>{o.label}</option>
                        ))}
                      </select>
                    </div>
                  </td>
                  <td>
                    {isEditingRemark ? (
                      <div style={{ display: 'flex', gap: 4, alignItems: 'center', minWidth: 220 }}>
                        <input
                          autoFocus
                          value={remarkDraft}
                          onChange={(e) => setRemarkDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') commitCustomRemark(lead.id);
                            if (e.key === 'Escape') setEditingRemarkId(null);
                          }}
                          placeholder="Type any remark…"
                          style={{ fontSize: 12, padding: '2px 4px', flex: 1 }}
                        />
                        <button onClick={() => commitCustomRemark(lead.id)} style={{ fontSize: 11, padding: '2px 6px' }}>Save</button>
                        <button className="secondary" onClick={() => setEditingRemarkId(null)} style={{ fontSize: 11, padding: '2px 6px' }}>Cancel</button>
                      </div>
                    ) : (
                      <div style={{ display: 'flex', gap: 4, alignItems: 'center', minWidth: 200, flexWrap: 'wrap' }}>
                        {lead.hr_remark && (
                          <div style={{ display: 'flex', alignItems: 'center', gap: 2, background: 'var(--accent-soft)', padding: '2px 4px', borderRadius: 2, fontSize: 11 }}>
                            <span>{lead.hr_remark}</span>
                            <button
                              onClick={() => saveRemark(lead.id, null)}
                              style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#888', padding: 0, fontSize: 10 }}
                              title="Clear this remark"
                            >
                              ✕
                            </button>
                          </div>
                        )}
                        <select
                          value=""
                          onChange={(e) => {
                            const val = e.target.value;
                            if (!val) return;
                            if (val === '__custom__') startCustomRemark(lead);
                            else saveRemark(lead.id, val);
                            e.target.value = '';
                          }}
                          style={{ fontSize: 12, padding: '2px 4px', borderRadius: 3 }}
                        >
                          <option value="">{lead.hr_remark ? '↻' : '+'}</option>
                          {REMARK_OPTIONS.map((r) => (
                            <option key={r.value} value={r.value}>{r.label}</option>
                          ))}
                        </select>
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
