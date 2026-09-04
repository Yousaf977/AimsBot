import { useEffect, useState } from 'react';
import { apiFetch } from '../api.js';
import { formatDateTime as formatDate } from '../timeFormat.js';

// Referrals - candidates who filled in the optional "Do you have any
// potential candidate to refer us" section on the public check-in form (see
// backend routes/publicForms.js) - a filtered view of the same CV Database
// data (backend/src/services/cvSubmissions.js listReferrals), restricted to
// submissions that actually have a referral on them. Office-scoped exactly
// like CV Database/Leads (see CvDatabase.jsx/LeadsViewer.jsx) - an ordinary
// HR/office login only ever sees its own office's referrals, same as
// everywhere else in the app. Read-only (nothing here is HR-editable, it's
// just what the candidate themselves typed on the form).

const CITIES = ['Faisalabad', 'Lahore', 'Islamabad'];

export default function ReferralsViewer({ session }) {
  const isAdmin = !session || session.role === 'admin';
  const isRestrictedAdmin = session?.role === 'restricted_admin';
  const hasOfficeChoice = isAdmin || isRestrictedAdmin;
  const officeChoices = isAdmin ? CITIES : session?.offices || [];

  const [city, setCity] = useState('');
  const [referrals, setReferrals] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  useEffect(() => {
    setLoading(true);
    setError(null);
    const query = hasOfficeChoice && city ? `?city=${encodeURIComponent(city)}` : '';
    apiFetch(`/admin/referrals${query}`)
      .then((data) => setReferrals(data.referrals))
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [city]);

  return (
    <div className="card">
      <div className="button-row" style={{ marginTop: 0, justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
        <h2 style={{ margin: 0 }}>Referrals{!hasOfficeChoice && ` — ${session.office}`}</h2>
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
      <p className="muted" style={{ marginTop: 4 }}>
        Candidates who named a referral on the check-in form - Referral Bonus: Flat PKR 5,000 on a successful referral
        along with a 5% residual commission for up to 1 year.
      </p>

      {loading && <p className="muted">Loading…</p>}
      {error && <p className="status-line error">{error}</p>}

      {!loading && !error && (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>Referrer Name</th>
                <th>Referrer Contact</th>
                <th>Referred Candidate</th>
                <th>Candidate Phone</th>
                <th>City</th>
                <th>Submitted</th>
              </tr>
            </thead>
            <tbody>
              {referrals.length === 0 && (
                <tr>
                  <td colSpan={6} className="muted">No referrals yet.</td>
                </tr>
              )}
              {referrals.map((r) => (
                <tr key={r.id}>
                  <td>{r.referralName || <span className="muted">—</span>}</td>
                  <td>
                    {r.referralContact ? <a href={`tel:${r.referralContact}`}>{r.referralContact}</a> : <span className="muted">—</span>}
                  </td>
                  <td>{r.name}</td>
                  <td><a href={`tel:${r.phone}`}>{r.phone}</a></td>
                  <td>{r.city || <span className="muted">—</span>}</td>
                  <td style={{ whiteSpace: 'nowrap' }}>{formatDate(r.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
