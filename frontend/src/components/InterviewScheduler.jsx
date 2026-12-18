import { useEffect, useMemo, useRef, useState } from 'react';
import { apiFetch } from '../api.js';
import { formatDateTime as formatDate, getKarachiNow } from '../timeFormat.js';
import { OUTCOME_OPTIONS, parseOutcomes, serializeOutcomes, applyOutcomeChange, invertOutcomeChange, patchOutcome } from '../outcomeOptions.js';

const CITIES = ['Faisalabad', 'Lahore', 'Islamabad'];
const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function dayKey(date) {
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

function sameDay(a, b) {
  return dayKey(a) === dayKey(b);
}

// Builds a 7-column Sun-Sat grid for the given month, padding leading/
// trailing cells with `null` so every row has exactly 7 entries - no
// external calendar library, matching this project's hand-rolled-UI style
// (e.g. Icon.jsx's inline SVGs instead of an icon package).
function buildMonthGrid(viewMonth) {
  const year = viewMonth.getFullYear();
  const month = viewMonth.getMonth();
  const firstDay = new Date(year, month, 1);
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const cells = [];
  for (let i = 0; i < firstDay.getDay(); i++) cells.push(null);
  for (let d = 1; d <= daysInMonth; d++) cells.push(new Date(year, month, d));
  while (cells.length % 7 !== 0) cells.push(null);
  return cells;
}

function LeadDetailPanel({ lead, onClose, onSetOutcome }) {
  if (!lead) return null;
  const outcomes = parseOutcomes(lead.interview_outcome);
  return (
    <div
      style={{
        position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', display: 'flex',
        alignItems: 'center', justifyContent: 'center', zIndex: 1000,
      }}
      onClick={onClose}
    >
      <div className="card" style={{ maxWidth: 420, width: '90%' }} onClick={(e) => e.stopPropagation()}>
        <div className="button-row" style={{ marginTop: 0, justifyContent: 'space-between' }}>
          <h3 style={{ margin: 0 }}>{lead.name || 'Unnamed candidate'}</h3>
          <button className="secondary" onClick={onClose}>✕</button>
        </div>
        <table style={{ width: '100%', fontSize: 13.5 }}>
          <tbody>
            <tr><td className="muted">Phone</td><td>{lead.phone}</td></tr>
            <tr><td className="muted">Email</td><td>{lead.email}</td></tr>
            <tr><td className="muted">City</td><td>{lead.living_city}</td></tr>
            <tr><td className="muted">Job applied for</td><td>{lead.job_applied_for}</td></tr>
            <tr><td className="muted">Source office</td><td>{lead.source_office}</td></tr>
            <tr><td className="muted">Channel</td><td style={{ textTransform: 'capitalize' }}>{lead.channel || 'whatsapp'}</td></tr>
            <tr><td className="muted">Interview date</td><td>{formatDate(lead.interview_date)}</td></tr>
            <tr>
              <td className="muted">CV</td>
              <td>{lead.cv_link ? <a href={lead.cv_link} target="_blank" rel="noreferrer">View CV</a> : <span className="muted">Not available</span>}</td>
            </tr>
          </tbody>
        </table>
        <div style={{ marginTop: 14 }}>
          <label className="muted" style={{ display: 'block', marginBottom: 4, fontSize: 12.5 }}>Interview outcome</label>
          <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginBottom: outcomes.length > 0 ? 6 : 0 }}>
            {outcomes.map((outcomeVal) => (
              <div key={outcomeVal} style={{ display: 'flex', alignItems: 'center', gap: 3, background: 'var(--accent-soft)', padding: '3px 6px', borderRadius: 2, fontSize: 12 }}>
                <span>{OUTCOME_OPTIONS.find((o) => o.value === outcomeVal)?.label || outcomeVal}</span>
                <button
                  onClick={() => onSetOutcome(lead, { remove: [outcomeVal] })}
                  style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', padding: 0 }}
                >
                  ✕
                </button>
              </div>
            ))}
          </div>
          <select
            value=""
            onChange={(e) => {
              const val = e.target.value;
              if (val && !outcomes.includes(val)) onSetOutcome(lead, { add: [val] });
            }}
          >
            <option value="">Add outcome...</option>
            {OUTCOME_OPTIONS.filter((o) => o.value).map((o) => (
              <option key={o.value} value={o.value}>{o.label}</option>
            ))}
          </select>
        </div>
      </div>
    </div>
  );
}

export default function InterviewScheduler({ session }) {
  const isAdmin = session?.role === 'admin';
  const isRestrictedAdmin = session?.role === 'restricted_admin';
  // A restricted_admin gets a dropdown too, just scoped to its permitted
  // offices instead of all 3 - true HR (office role) never gets one at all.
  const hasOfficeChoice = isAdmin || isRestrictedAdmin;
  const officeChoices = isAdmin ? CITIES : session?.offices || [];
  const [city, setCity] = useState('');
  const [interviews, setInterviews] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [viewMonth, setViewMonth] = useState(() => {
    const now = getKarachiNow();
    return new Date(now.getFullYear(), now.getMonth(), 1);
  });
  const [selectedDay, setSelectedDay] = useState(null);
  const [selectedLead, setSelectedLead] = useState(null);
  const outcomeWriteSeq = useRef(0);
  const pendingOutcomeWrites = useRef(0);

  // Polled (not just loaded once) so an interview whose lead was deleted
  // elsewhere - e.g. its conversation/social chat was deleted, which now
  // cascades to remove the matching lead too (see services/leads.js
  // deleteLeadsByPhone) - disappears from this view on its own, without
  // needing a manual tab switch/refresh.
  //
  // Outcomes are read straight from each lead's own interview_outcome
  // field (see parseOutcomes below) rather than a separate multi-select
  // Map kept alongside it - a second copy of the same data went stale
  // whenever this 5-second poll landed mid-save (real network latency on
  // the live site, near-instant on localhost, which is why this never
  // showed up there): the poll would blank the copy before an in-flight
  // PATCH had a chance to land, erasing a selection the user had just
  // made. Reading interview_outcome directly means there's only one
  // source of truth, and setOutcome's optimistic update to it already
  // keeps the UI responsive without a second copy to desync.
  useEffect(() => {
    let cancelled = false;
    function load(isFirstLoad) {
      if (isFirstLoad) setLoading(true);
      const query = hasOfficeChoice && city ? `?city=${encodeURIComponent(city)}` : '';
      const seqAtStart = outcomeWriteSeq.current;
      apiFetch(`/admin/interviews${query}`)
        .then((data) => {
          if (cancelled) return;
          // Skip polls that raced a local outcome write (would revert it).
          if (!isFirstLoad && (pendingOutcomeWrites.current > 0 || seqAtStart !== outcomeWriteSeq.current)) return;
          setInterviews(data.interviews);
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

  const byDay = useMemo(() => {
    const map = new Map();
    for (const lead of interviews) {
      if (!lead.interview_date) continue;
      const key = dayKey(new Date(lead.interview_date));
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(lead);
    }
    return map;
  }, [interviews]);

  // Default to today if it has interviews, otherwise the nearest upcoming
  // day that does - so HR isn't dropped on an empty day by default.
  useEffect(() => {
    if (selectedDay) return;
    const today = getKarachiNow();
    if (byDay.has(dayKey(today))) {
      setSelectedDay(today);
      return;
    }
    const upcoming = interviews
      .map((l) => new Date(l.interview_date))
      .filter((d) => d >= new Date(today.getFullYear(), today.getMonth(), today.getDate()))
      .sort((a, b) => a - b)[0];
    setSelectedDay(upcoming || today);
  }, [interviews, byDay, selectedDay]);

  // If the lead currently open in the detail popup was just deleted
  // elsewhere (its conversation/social chat was deleted, cascading to the
  // lead - see services/leads.js deleteLeadsByPhone), the next poll's
  // refreshed `interviews` no longer contains it - close the popup instead
  // of leaving it open on data that no longer exists.
  useEffect(() => {
    if (selectedLead && !interviews.some((l) => l.id === selectedLead.id)) {
      setSelectedLead(null);
    }
  }, [interviews, selectedLead]);

  // change = {add:[x]} or {remove:[x]}; applied optimistically from latest state.
  async function setOutcome(lead, change) {
    const update = (fn) => setInterviews((prev) => prev.map((l) => (l.id === lead.id ? { ...l, interview_outcome: fn(l.interview_outcome) } : l)));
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

  // Popup reads the live row so outcome edits and polls show up in it.
  const openLead = selectedLead ? interviews.find((l) => l.id === selectedLead.id) || selectedLead : null;

  const grid = buildMonthGrid(viewMonth);
  const today = getKarachiNow();
  const dayLeads = selectedDay ? byDay.get(dayKey(selectedDay)) || [] : [];

  return (
    <div className="card">
      <div className="button-row" style={{ marginTop: 0, justifyContent: 'space-between' }}>
        <h2 style={{ margin: 0 }}>Scheduled Interviews{!hasOfficeChoice && ` — ${session.office}`}</h2>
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

      {loading && <p className="muted">Loading…</p>}
      {error && <p className="status-line error">{error}</p>}

      {!loading && (
        <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap', marginTop: 12 }}>
          <div style={{ minWidth: 300 }}>
            <div className="button-row" style={{ marginTop: 0, justifyContent: 'space-between' }}>
              <button className="secondary" onClick={() => setViewMonth(new Date(viewMonth.getFullYear(), viewMonth.getMonth() - 1, 1))}>‹</button>
              <strong>{viewMonth.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })}</strong>
              <button className="secondary" onClick={() => setViewMonth(new Date(viewMonth.getFullYear(), viewMonth.getMonth() + 1, 1))}>›</button>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: 4, marginTop: 8 }}>
              {WEEKDAY_LABELS.map((w) => (
                <div key={w} className="muted" style={{ textAlign: 'center', fontSize: 11 }}>{w}</div>
              ))}
              {grid.map((date, i) => {
                if (!date) return <div key={i} />;
                const count = byDay.get(dayKey(date))?.length || 0;
                const isSelected = selectedDay && sameDay(date, selectedDay);
                const isToday = sameDay(date, today);
                return (
                  <div
                    key={i}
                    onClick={() => setSelectedDay(date)}
                    style={{
                      textAlign: 'center', padding: '6px 0', borderRadius: 6, cursor: 'pointer', fontSize: 12.5,
                      background: isSelected ? 'var(--accent)' : count > 0 ? 'var(--accent-soft)' : 'transparent',
                      border: isToday ? '1px solid var(--accent-dark)' : '1px solid transparent',
                      fontWeight: count > 0 ? 600 : 400,
                    }}
                  >
                    {date.getDate()}
                    {count > 0 && (
                      <div style={{ fontSize: 9, color: isSelected ? '#171923' : 'var(--accent-dark)' }}>{count}</div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          <div style={{ flex: 1, minWidth: 280 }}>
            <h4 style={{ marginTop: 0 }}>
              {selectedDay ? selectedDay.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' }) : 'Select a day'}
            </h4>
            {dayLeads.length === 0 && <p className="muted">No interviews scheduled this day.</p>}
            {dayLeads.map((lead) => {
              const outcomes = parseOutcomes(lead.interview_outcome);
              return (
                <div
                  key={lead.id}
                  style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', padding: '8px 0', borderBottom: '1px solid var(--border)', gap: 8 }}
                >
                  <div style={{ flex: 1 }}>
                    <strong style={{ cursor: 'pointer' }} onClick={() => setSelectedLead(lead)}>{lead.name || lead.phone}</strong>
                    <div className="muted" style={{ fontSize: 12 }}>{lead.living_city} · {lead.job_applied_for}</div>
                  </div>
                  <div style={{ minWidth: 200, background: 'var(--accent-soft)', borderRadius: 4, padding: '6px 8px' }}>
                    {/* Selected outcomes with remove buttons */}
                    <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginBottom: outcomes.length > 0 ? 6 : 0 }}>
                      {outcomes.map((outcomeVal) => {
                        const outcomeLabel = OUTCOME_OPTIONS.find((o) => o.value === outcomeVal)?.label || outcomeVal;
                        return (
                          <div key={outcomeVal} style={{ display: 'flex', alignItems: 'center', gap: 3, background: 'var(--card-bg)', padding: '3px 6px', borderRadius: 2, fontSize: 12 }}>
                            <span>{outcomeLabel}</span>
                            <button
                              onClick={() => setOutcome(lead, { remove: [outcomeVal] })}
                              style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', padding: 0 }}
                            >
                              ✕
                            </button>
                          </div>
                        );
                      })}
                    </div>

                    {/* Add outcome button */}
                    <select
                      onChange={(e) => {
                        const val = e.target.value;
                        if (val && !outcomes.includes(val)) {
                          setOutcome(lead, { add: [val] });
                        }
                        e.target.value = '';
                      }}
                      onClick={(e) => e.stopPropagation()}
                      style={{ fontSize: 12.5, padding: '4px', borderRadius: 3 }}
                    >
                      <option value="">Add outcome...</option>
                      {OUTCOME_OPTIONS.map((o) => (
                        <option key={o.value} value={o.value}>{o.label}</option>
                      ))}
                    </select>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      <LeadDetailPanel lead={openLead} onClose={() => setSelectedLead(null)} onSetOutcome={setOutcome} />
    </div>
  );
}
