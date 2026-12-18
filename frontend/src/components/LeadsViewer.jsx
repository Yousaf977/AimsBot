import { useEffect, useRef, useState } from 'react';
import { apiFetch, apiDownload, saveBlob } from '../api.js';
import Icon from './Icon.jsx';
import { formatDateTime as formatDate } from '../timeFormat.js';
import { OUTCOME_OPTIONS, parseOutcomes, serializeOutcomes, applyOutcomeChange, invertOutcomeChange, patchOutcome } from '../outcomeOptions.js';

const CITIES = ['Faisalabad', 'Lahore', 'Islamabad'];

function todayIso() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

// Same calendar-day comparison the backend uses (services/leads.js
// listInterviewsOnDate) - local time, matching what the <input type="date">
// value already represents.
function isoDateOf(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export default function LeadsViewer({ session }) {
  const isAdmin = !session || session.role === 'admin'; // no session prop = treat as admin (backward compatible)
  const isRestrictedAdmin = session?.role === 'restricted_admin';
  // A restricted_admin gets a dropdown too, just scoped to its permitted
  // offices instead of all 3 - true HR (office role) never gets one at all.
  const hasOfficeChoice = isAdmin || isRestrictedAdmin;
  const officeChoices = isAdmin ? CITIES : session?.offices || [];

  const [city, setCity] = useState('');
  const [leads, setLeads] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [sheetUrl, setSheetUrl] = useState(null);
  const [interviewDate, setInterviewDate] = useState(todayIso());
  const [filterByDate, setFilterByDate] = useState(false);
  const [downloadingInterviews, setDownloadingInterviews] = useState(false);
  const [downloadError, setDownloadError] = useState(null);

  // Two scrollable elements (the decorative top bar and the actual table
  // body) kept in sync by mirroring scrollLeft between them - dragging
  // either one moves the other, so the top bar acts as a real horizontal
  // scrollbar without duplicating the table's content.
  const topScrollRef = useRef(null);
  const tableScrollRef = useRef(null);
  const syncingScroll = useRef(false);
  const [tableScrollWidth, setTableScrollWidth] = useState(1400);
  const outcomeWriteSeq = useRef(0);
  const pendingOutcomeWrites = useRef(0);

  function handleTopScroll() {
    if (syncingScroll.current || !topScrollRef.current || !tableScrollRef.current) return;
    syncingScroll.current = true;
    tableScrollRef.current.scrollLeft = topScrollRef.current.scrollLeft;
    syncingScroll.current = false;
  }

  function handleTableScroll() {
    if (syncingScroll.current || !topScrollRef.current || !tableScrollRef.current) return;
    syncingScroll.current = true;
    topScrollRef.current.scrollLeft = tableScrollRef.current.scrollLeft;
    syncingScroll.current = false;
  }

  // The top scrollbar is a fake/decorative element - its inner spacer div
  // must match the real table's full scrollable width, or dragging it to
  // its own max won't scroll the table all the way to its actual right
  // edge (badges in Interview Outcome make each row's width vary, so this
  // can't be a fixed number - it's re-measured whenever the rendered rows
  // change size).
  useEffect(() => {
    const el = tableScrollRef.current;
    if (!el) return;
    function measure() {
      setTableScrollWidth(el.scrollWidth);
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  });

  useEffect(() => {
    apiFetch('/admin/spreadsheet-link').then((data) => setSheetUrl(data.url)).catch(() => {});
  }, []);

  // Polled (not just loaded once) so a lead deleted elsewhere - e.g. its
  // conversation/social chat was deleted, which now cascades to remove the
  // matching lead too (see services/leads.js deleteLeadsByPhone) - disappears
  // from this view on its own, without needing a manual tab switch/refresh.
  useEffect(() => {
    let cancelled = false;
    function load(isFirstLoad) {
      if (isFirstLoad) setLoading(true);
      // Office (HR) accounts always get their own office's leads regardless of
      // this query - the server ignores/overrides it for them - so there's no
      // real filter to send in that case, only the dropdown (admin/restricted_admin) matters.
      const query = hasOfficeChoice && city ? `?city=${encodeURIComponent(city)}` : '';
      const seqAtStart = outcomeWriteSeq.current;
      apiFetch(`/admin/leads${query}`)
        .then((data) => {
          if (cancelled) return;
          // Skip polls that raced a local outcome write (would revert it).
          if (!isFirstLoad && (pendingOutcomeWrites.current > 0 || seqAtStart !== outcomeWriteSeq.current)) return;
          setLeads(data.leads);
          setError(null);
        })
        .catch((err) => !cancelled && setError(err.message))
        .finally(() => !cancelled && isFirstLoad && setLoading(false));
    }
    load(true);
    const id = setInterval(() => load(false), 5000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [city]);

  // change = {add:[x]} or {remove:[x]}; applied optimistically from latest state.
  async function setOutcome(lead, change) {
    const update = (fn) => setLeads((prev) => prev.map((l) => (l.id === lead.id ? { ...l, interview_outcome: fn(l.interview_outcome) } : l)));
    outcomeWriteSeq.current++;
    pendingOutcomeWrites.current++;
    update((raw) => applyOutcomeChange(raw, change));
    try {
      const outcomes = await patchOutcome(apiFetch, lead.id, change);
      if (outcomes && pendingOutcomeWrites.current === 1) update(() => serializeOutcomes(outcomes));
    } catch (err) {
      update((raw) => applyOutcomeChange(raw, invertOutcomeChange(change)));
      setError(err.message);
    } finally {
      pendingOutcomeWrites.current--;
      outcomeWriteSeq.current++;
    }
  }

  // Downloads as an .xlsx, for whatever office scope this account already
  // has (server-enforced, same as every other query in this component - the
  // city dropdown above, if shown, is honored too). Only scoped to
  // `interviewDate` when "Show only this day's leads" is checked - otherwise
  // downloads every lead, matching what the table itself is currently showing.
  async function handleDownloadInterviews() {
    setDownloadingInterviews(true);
    setDownloadError(null);
    try {
      const params = new URLSearchParams();
      if (filterByDate) params.set('date', interviewDate);
      if (hasOfficeChoice && city) params.set('city', city);
      const qs = params.toString();
      const { blob, filename } = await apiDownload(`/admin/interviews/export${qs ? `?${qs}` : ''}`);
      saveBlob(blob, filename);
    } catch (err) {
      setDownloadError(err.message);
    } finally {
      setDownloadingInterviews(false);
    }
  }

  async function handleDelete(lead) {
    if (!window.confirm(`Permanently delete the lead record for ${lead.name || lead.phone}? This cannot be undone.`)) return;
    try {
      await apiFetch(`/admin/leads/${lead.id}`, { method: 'DELETE' });
      setLeads((prev) => prev.filter((l) => l.id !== lead.id));
    } catch (err) {
      setError(err.message);
    }
  }

  // When filtering by day, sort soonest-interview-first (not the default
  // "recently updated" order) so HR dials down the list in the actual order
  // interviews are scheduled, and only show candidates with an interview on
  // that exact calendar day.
  const dayMatches = leads.filter((l) => l.interview_date && isoDateOf(l.interview_date) === interviewDate);
  const displayedLeads = filterByDate
    ? dayMatches.slice().sort((a, b) => a.interview_date - b.interview_date)
    : leads;

  return (
    <div className="card">
      <div className="button-row" style={{ marginTop: 0, justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
        <h2 style={{ margin: 0 }}>Leads{!hasOfficeChoice && ` — ${session.office}`}</h2>
        <div style={{ display: 'flex', alignItems: 'flex-end', gap: 16, flexWrap: 'wrap' }}>
          {sheetUrl && (
            <a href={sheetUrl} target="_blank" rel="noreferrer" style={{ marginBottom: 6 }}>📊 Open Google Sheet</a>
          )}
          {hasOfficeChoice && (
            <div>
              <label style={{ margin: 0 }}>Filter by city</label>
              <select value={city} onChange={(e) => setCity(e.target.value)}>
                <option value="">{isAdmin ? 'All cities' : 'All my offices'}</option>
                {officeChoices.map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
            </div>
          )}
        </div>
      </div>

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 14,
          flexWrap: 'wrap',
          margin: '14px 0',
          padding: '12px 16px',
          borderRadius: 12,
          background: 'linear-gradient(135deg, var(--accent-soft), transparent)',
          border: '1px solid var(--accent)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 22, lineHeight: 1 }}>📅</div>
        <div>
          <label style={{ margin: 0, fontWeight: 700, fontSize: 12.5 }}>Interview Day</label>
          <input
            type="date"
            value={interviewDate}
            onChange={(e) => setInterviewDate(e.target.value)}
            style={{ display: 'block', marginTop: 2 }}
          />
        </div>
        <label className="checkbox-row" style={{ margin: 0, fontWeight: 600 }}>
          <input type="checkbox" checked={filterByDate} onChange={(e) => setFilterByDate(e.target.checked)} />
          Show only this day's leads
        </label>
        {filterByDate && (
          <span className="badge success">{dayMatches.length} scheduled</span>
        )}
        <button
          className="secondary"
          onClick={handleDownloadInterviews}
          disabled={downloadingInterviews}
          title={filterByDate ? `Download interviews scheduled on ${interviewDate}` : 'Download every lead (all dates)'}
          style={{ marginLeft: 'auto' }}
        >
          {downloadingInterviews ? 'Preparing…' : filterByDate ? '📊 Download This Day (Excel)' : '📊 Download All Leads (Excel)'}
        </button>
      </div>
      {downloadError && <p className="status-line error">{downloadError}</p>}

      {loading && <p className="muted">Loading…</p>}
      {error && <p className="status-line error">{error}</p>}

      {!loading && !error && (
        <div style={{ width: '100%' }}>
          {/* Top Horizontal Scrollbar - mirrors the table's scrollLeft */}
          <div
            ref={topScrollRef}
            onScroll={handleTopScroll}
            style={{
              width: '100%',
              height: '14px',
              overflowX: 'auto',
              overflowY: 'hidden',
              marginBottom: '4px',
              borderRadius: '4px',
              background: 'var(--accent-soft)',
              cursor: 'grab'
            }}
          >
            <div style={{ width: `${tableScrollWidth}px`, height: '1px' }}></div>
          </div>

          {/* Main Table Scroll Container */}
          <div
            ref={tableScrollRef}
            onScroll={handleTableScroll}
            className="table-scroll"
            style={{
              maxHeight: '70vh',
              overflowY: 'scroll',
              overflowX: 'auto',
              position: 'relative',
              width: '100%',
            }}
          >
            <table style={{ minWidth: '1400px', width: '100%', borderCollapse: 'collapse' }}>
            <thead style={{ position: 'sticky', top: 0, zIndex: 10, background: 'var(--card-bg)', boxShadow: '0 2px 4px rgba(0,0,0,0.1)' }}>
              <tr>
                <th>Updated</th>
                <th>Interview Date</th>
                <th>Name</th>
                <th>Phone</th>
                <th>Email</th>
                <th>Living City</th>
                <th>Job Applied For</th>
                <th>Source Office</th>
                <th>Channel</th>
                <th>CV</th>
                <th>Interview Outcome</th>
                {isAdmin && <th></th>}
              </tr>
            </thead>
            <tbody>
              {displayedLeads.length === 0 && (
                <tr>
                  <td colSpan={isAdmin ? 12 : 11} className="muted">
                    {filterByDate ? 'No interviews scheduled for this day.' : 'No leads yet.'}
                  </td>
                </tr>
              )}
              {displayedLeads.map((lead) => (
                <tr key={lead.id}>
                  <td>{formatDate(lead.updated_at)}</td>
                  <td>{lead.interview_date ? formatDate(lead.interview_date) : <span className="muted">Not scheduled</span>}</td>
                  <td>{lead.name}</td>
                  <td>
                    <a href={`tel:${lead.phone}`} title="Call this candidate">📞 {lead.phone}</a>
                  </td>
                  <td>{lead.email}</td>
                  <td>{lead.living_city}</td>
                  <td>{lead.job_applied_for}</td>
                  <td>{lead.source_office}</td>
                  <td style={{ textTransform: 'capitalize' }}>{lead.channel || 'whatsapp'}</td>
                  <td>
                    {lead.cv_link ? (
                      <a href={lead.cv_link} target="_blank" rel="noreferrer">View CV</a>
                    ) : (
                      <span className="muted">Not Available</span>
                    )}
                  </td>
                  <td>
                    {(() => {
                      const outcomes = parseOutcomes(lead.interview_outcome);
                      return (
                        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', alignItems: 'center', minWidth: 200 }}>
                          {/* Selected outcomes badges */}
                          {outcomes.map((outcomeVal) => {
                            const outcomeLabel = OUTCOME_OPTIONS.find((o) => o.value === outcomeVal)?.label || outcomeVal;
                            return (
                              <div key={outcomeVal} style={{ display: 'flex', alignItems: 'center', gap: 2, background: 'var(--accent-soft)', padding: '2px 4px', borderRadius: 2, fontSize: 11 }}>
                                <span>{outcomeLabel}</span>
                                <button
                                  onClick={() => setOutcome(lead, { remove: [outcomeVal] })}
                                  style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', padding: 0, fontSize: 10 }}
                                >
                                  ✕
                                </button>
                              </div>
                            );
                          })}

                          {/* Add outcome dropdown */}
                          <select
                            onChange={(e) => {
                              const val = e.target.value;
                              if (val && !outcomes.includes(val)) {
                                setOutcome(lead, { add: [val] });
                              }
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
                      );
                    })()}
                  </td>
                  {isAdmin && (
                    <td>
                      <button
                        className="secondary"
                        style={{ display: 'flex', alignItems: 'center', color: 'var(--danger)' }}
                        title="Permanently delete this lead"
                        onClick={() => handleDelete(lead)}
                      >
                        <Icon name="trash" size={15} />
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        </div>
      )}
    </div>
  );
}
