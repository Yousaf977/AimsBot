import { useEffect, useState } from 'react';
import { apiFetch } from '../api.js';
import { formatDateTime as formatDate } from '../timeFormat.js';

const CITIES = ['Faisalabad', 'Lahore', 'Islamabad'];

function formatDuration(startedAt, connectedAt, endedAt) {
  if (!connectedAt || !endedAt) return '—';
  const secs = Math.max(0, Math.round((endedAt - connectedAt) / 1000));
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

const STATUS_BADGE = {
  ended: 'success',
  hangup: 'success',
  active: 'success',
  ringing: 'neutral',
  rejected: 'error',
  missed: 'error',
};

// Every person who has CALLED this office's WhatsApp number - separate from
// Conversations, which only ever shows candidates who sent a text message.
// Available to every office and admin, each scoped to their own office(s)
// exactly like Conversations/Leads, with its own grantable "calllogs"
// permission for a restricted_admin (see routes/admin.js SECTION_KEYS).
// There is deliberately no "message this contact" action here - WhatsApp
// only allows a business to send free-form text to a number that has
// messaged IN within the last 24 hours, and a candidate who only ever
// called never opens that window, so a first-outreach text would just fail
// against the real Meta API.
export default function CallLog({ session }) {
  const isAdmin = session?.role === 'admin';
  const isRestrictedAdmin = session?.role === 'restricted_admin';
  const hasOfficeChoice = isAdmin || isRestrictedAdmin;
  const officeChoices = isAdmin ? CITIES : session?.offices || [];

  const [city, setCity] = useState('');
  const [calls, setCalls] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  useEffect(() => {
    let cancelled = false;
    function load(isFirstLoad) {
      if (isFirstLoad) setLoading(true);
      const query = hasOfficeChoice && city ? `?city=${encodeURIComponent(city)}` : '';
      apiFetch(`/admin/call-log${query}`)
        .then((data) => {
          if (cancelled) return;
          setCalls(data.calls);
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

  return (
    <div className="card">
      <div className="button-row" style={{ marginTop: 0, justifyContent: 'space-between' }}>
        <h2 style={{ margin: 0 }}>Call Log{!hasOfficeChoice && ` — ${session.office}`}</h2>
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

      {!loading && !error && (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>When</th>
                <th>Contact</th>
                <th>Number</th>
                {hasOfficeChoice && <th>Office</th>}
                <th>Direction</th>
                <th>Status</th>
                <th>Duration</th>
              </tr>
            </thead>
            <tbody>
              {calls.length === 0 && (
                <tr>
                  <td colSpan={hasOfficeChoice ? 7 : 6} className="muted">No calls yet.</td>
                </tr>
              )}
              {calls.map((call) => (
                <tr key={call.id}>
                  <td>{formatDate(call.startedAt)}</td>
                  <td>{call.name || <span className="muted">Unnamed</span>}</td>
                  <td>{call.contactId}</td>
                  {hasOfficeChoice && <td>{call.office}</td>}
                  <td style={{ textTransform: 'capitalize' }}>{call.direction}</td>
                  <td>
                    <span className={`badge ${STATUS_BADGE[call.status] || 'neutral'}`}>{call.status}</span>
                  </td>
                  <td>{formatDuration(call.startedAt, call.connectedAt, call.endedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
