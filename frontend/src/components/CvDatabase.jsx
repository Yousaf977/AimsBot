import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { apiFetch, apiDownload, saveBlob } from '../api.js';
import { formatDateTime as formatDate } from '../timeFormat.js';
import { INTERVIEWER_OPTIONS } from '../interviewerOptions.js';
import Icon from './Icon.jsx';

// CV Database - candidates who scanned the office QR code and filled the
// public walk-in check-in form (see backend routes/publicForms.js GET
// /apply) right before their interview. Laid out as a spreadsheet - one row
// per candidate, matching HR's existing manual tracking sheet exactly:
// the first group of columns (Name..Source) is auto-filled from what the
// candidate submitted and is read-only here; everything after that is
// filled in by HR from this table as the candidate moves through interview/
// training, saved inline (dropdowns save on change, text boxes on blur) via
// PATCH /admin/cv-submissions/:id (backend/src/services/cvSubmissions.js
// validates the same dropdown option lists mirrored below - keep them in
// sync if either side ever changes).
//
// Office-scoped exactly like Leads (see LeadsViewer.jsx): each office has
// its OWN QR code/link (/apply/<city> - see the QR panel below and
// routes/publicForms.js), so a submission is tagged with the right office
// automatically by which QR was scanned, never a dropdown the candidate has
// to pick correctly themselves. An ordinary HR/office login only ever sees
// its own office's candidates here, same as everywhere else in the app
// (backend admin.js requireSection('cvdatabase') + resolveOfficeScopeFor).

const CITIES = ['Faisalabad', 'Lahore', 'Islamabad'];

function todayIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function isoDateOf(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const CANDIDATE_SOURCE_OPTIONS = ['Reference', 'Walk-in', 'Indeed', 'LinkedIn', 'Meta Ads'];
const REMARKS_OPTIONS = ['Scheduled', 'Unscheduled'];
const STATUS_OPTIONS = ['Shortlisted', 'Rejected', 'Further Interview', 'Pending'];
const ACKNOWLEDGEMENT_OPTIONS = ['ACKNOWLEGED', 'Not-ACKNOWLEGED', 'N/A'];
const APPEARED_OPTIONS = ['Appeared', 'N/A'];
const FINAL_STATUS_OPTIONS = ['Failed', 'Hired', 'N/A', 'Hang Up'];
const LEFT_RESIGN_TERMINATE_OPTIONS = [
  'POOR COMMUNICATION', 'NO ANSWER', 'INVALID NUM', 'STUDENT/NOT INTERESTED',
  'NOT RESPONDING', 'COME TOMORROW', 'POWERED OFF', 'BUSY', 'CALL BACK',
];

function SelectCell({ value, options, onChange }) {
  return (
    <select value={value || ''} onChange={(e) => onChange(e.target.value || null)} style={{ fontSize: 12.5, width: '100%' }}>
      <option value="">—</option>
      {options.map((o) => (
        <option key={o} value={o}>{o}</option>
      ))}
    </select>
  );
}

function TextCell({ value, onCommit, type = 'text' }) {
  const [draft, setDraft] = useState(value || '');
  useEffect(() => setDraft(value || ''), [value]);
  return (
    <input
      type={type}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => { if (draft !== (value || '')) onCommit(draft); }}
      style={{ fontSize: 12.5, width: type === 'date' ? 130 : 100, padding: '3px 5px' }}
    />
  );
}

export default function CvDatabase({ session }) {
  const isAdmin = !session || session.role === 'admin'; // no session prop = treat as admin (backward compatible)
  const isRestrictedAdmin = session?.role === 'restricted_admin';
  // A restricted_admin gets a dropdown too, just scoped to its permitted
  // offices instead of all 3 - true HR (office role) never gets one at all,
  // it only ever sees its own office (server ignores/overrides ?city= for it).
  const hasOfficeChoice = isAdmin || isRestrictedAdmin;
  const officeChoices = isAdmin ? CITIES : session?.offices || [];

  const [city, setCity] = useState('');
  const [submissions, setSubmissions] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null); // list load failure only
  const [actionError, setActionError] = useState(null); // edit/download/QR failures - don't hide the table
  const [filterByDate, setFilterByDate] = useState(false);
  const [submissionDate, setSubmissionDate] = useState(todayIso());
  const [onlyShortlisted, setOnlyShortlisted] = useState(false);
  const [showQr, setShowQr] = useState(false);
  const [qrDataUrls, setQrDataUrls] = useState({}); // office -> data URL, generated lazily per office
  const [publicBaseUrl, setPublicBaseUrl] = useState(undefined); // undefined = not fetched yet
  const [downloading, setDownloading] = useState(false);

  function load() {
    setLoading(true);
    setError(null);
    const query = hasOfficeChoice && city ? `?city=${encodeURIComponent(city)}` : '';
    apiFetch(`/admin/cv-submissions${query}`)
      .then((data) => setSubmissions(data.submissions))
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
  }

  useEffect(load, [city]);
  useEffect(() => {
    apiFetch('/admin/cv-submissions/public-base-url')
      .then((data) => setPublicBaseUrl(data.publicBaseUrl))
      .catch(() => setPublicBaseUrl(null));
  }, []);

  // Each office gets its OWN QR code/link (/apply/<city>) - per explicit
  // instruction, that's what actually segregates a submission to the right
  // office, not a dropdown the candidate has to remember to pick correctly.
  // Prefer the configured public (ngrok/production) URL over
  // window.location.origin - the dashboard is very often viewed at
  // localhost during dev/testing, which a candidate's phone can't reach at
  // all. Falls back to the current origin once we know PUBLIC_BASE_URL
  // genuinely isn't configured (real production domain case).
  function applyUrlFor(office) {
    if (publicBaseUrl === undefined) return null;
    return `${publicBaseUrl || window.location.origin}/apply/${office}`;
  }

  // Which office(s) to show a QR for: true HR always just their own office;
  // admin/restricted_admin get whichever office the city filter is set to,
  // or every office they can see if no filter is picked.
  const qrOffices = hasOfficeChoice ? (city ? [city] : officeChoices) : [session.office];

  // Regenerates whenever the panel is open and the set of offices to show
  // changes (e.g. HR switches the city filter while the QR panel is still
  // open) - not just on the initial toggle-open.
  useEffect(() => {
    if (!showQr) return;
    for (const office of qrOffices) {
      const url = applyUrlFor(office);
      if (url && !qrDataUrls[office]) {
        QRCode.toDataURL(url, { width: 220, margin: 1 })
          .then((dataUrl) => setQrDataUrls((prev) => ({ ...prev, [office]: dataUrl })))
          .catch((err) => setActionError(err.message));
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showQr, city, publicBaseUrl]);

  function toggleQr() {
    setShowQr((prev) => !prev);
  }

  async function updateField(id, field, value) {
    const oldValue = submissions.find((s) => s.id === id)?.[field];
    setSubmissions((rows) => rows.map((s) => (s.id === id ? { ...s, [field]: value } : s)));
    setActionError(null);
    try {
      await apiFetch(`/admin/cv-submissions/${id}`, { method: 'PATCH', body: JSON.stringify({ [field]: value }) });
    } catch (err) {
      // Revert only this field (and only if nothing newer replaced it), not
      // the whole list - other concurrent edits may have succeeded.
      setSubmissions((rows) => rows.map((s) => (s.id === id && s[field] === value ? { ...s, [field]: oldValue } : s)));
      setActionError(err.message);
    }
  }

  async function deleteSubmission(id, name) {
    if (!window.confirm(`Permanently delete ${name || 'this'} submission? This cannot be undone.`)) return;
    try {
      await apiFetch(`/admin/cv-submissions/${id}`, { method: 'DELETE' });
      setSubmissions((prev) => prev.filter((s) => s.id !== id));
    } catch (err) {
      setActionError(err.message);
    }
  }

  async function handleDownload() {
    setDownloading(true);
    setActionError(null);
    try {
      const params = new URLSearchParams();
      if (hasOfficeChoice && city) params.set('city', city);
      if (filterByDate) params.set('date', submissionDate);
      if (onlyShortlisted) params.set('status', 'Shortlisted');
      const qs = params.toString();
      const { blob, filename } = await apiDownload(`/admin/cv-submissions/export${qs ? `?${qs}` : ''}`);
      saveBlob(blob, filename);
    } catch (err) {
      setActionError(err.message);
    } finally {
      setDownloading(false);
    }
  }

  // Same "the checkbox only changes what's ON SCREEN + what gets
  // downloaded, not a separate server round trip" pattern as Leads' "Show
  // only this day's leads" (see LeadsViewer.jsx) - both filters can combine
  // (e.g. only Shortlisted candidates from one specific day).
  const displayedSubmissions = submissions.filter((s) => {
    if (filterByDate && isoDateOf(s.createdAt) !== submissionDate) return false;
    if (onlyShortlisted && s.status !== 'Shortlisted') return false;
    return true;
  });

  return (
    <div className="card">
      <div className="button-row" style={{ marginTop: 0, justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
        <h2 style={{ margin: 0 }}>CV Database{!hasOfficeChoice && ` — ${session.office}`}</h2>
        <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8, flexWrap: 'wrap' }}>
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
          <button className="secondary" onClick={toggleQr}>
            {showQr ? 'Hide QR Code' : '📱 Get Check-In QR Code'}
          </button>
          <button
            className="secondary"
            onClick={handleDownload}
            disabled={downloading || displayedSubmissions.length === 0}
            title={filterByDate ? `Download submissions from ${submissionDate}${onlyShortlisted ? ' (Shortlisted only)' : ''}` : 'Download every submission in scope'}
          >
            {downloading ? 'Downloading…' : filterByDate || onlyShortlisted ? '⬇ Download Filtered (Excel)' : '⬇ Download Excel'}
          </button>
        </div>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap', margin: '10px 0' }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, margin: 0, fontWeight: 500 }}>
          <input type="checkbox" checked={filterByDate} onChange={(e) => setFilterByDate(e.target.checked)} />
          Show only this day's submissions
        </label>
        {filterByDate && (
          <input type="date" value={submissionDate} onChange={(e) => setSubmissionDate(e.target.value)} />
        )}
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, margin: 0, fontWeight: 500 }}>
          <input type="checkbox" checked={onlyShortlisted} onChange={(e) => setOnlyShortlisted(e.target.checked)} />
          Only Shortlisted
        </label>
      </div>

      <p className="muted" style={{ marginTop: 4 }}>
        Candidates who scanned the office QR code and filled the check-in form before their interview. Name/Phone/Gender/
        Source are filled by the candidate; the rest is tracked by HR here.
      </p>

      {showQr && (
        <div style={{ margin: '14px 0', display: 'flex', gap: 14, flexWrap: 'wrap' }}>
          {qrOffices.map((office) => {
            const url = applyUrlFor(office);
            const dataUrl = qrDataUrls[office];
            return (
              <div
                key={office}
                style={{ flex: '1 1 220px', maxWidth: 260, padding: 16, borderRadius: 10, background: 'var(--accent-soft)', border: '1px solid var(--accent)', textAlign: 'center' }}
              >
                <p style={{ fontWeight: 700, marginTop: 0, marginBottom: 8 }}>{office}</p>
                {!url ? (
                  <p className="muted">Loading…</p>
                ) : !dataUrl ? (
                  <p className="muted">Generating…</p>
                ) : (
                  <img src={dataUrl} alt={`${office} check-in form QR code`} style={{ background: '#fff', padding: 10, borderRadius: 8, maxWidth: '100%' }} />
                )}
                {url && (
                  <p style={{ fontSize: 12, marginTop: 10, marginBottom: 0 }}>
                    Print for {office} reception - scanning it opens <strong>only</strong> the check-in form,
                    pre-filled to this office. <a href={url} target="_blank" rel="noreferrer">{url}</a>
                  </p>
                )}
              </div>
            );
          })}
          {!publicBaseUrl && qrOffices.length > 0 && (
            <p style={{ flexBasis: '100%', color: 'var(--danger)', fontSize: 12.5 }}>
              No PUBLIC_BASE_URL configured on the server - these links only work on the device viewing this
              dashboard right now, not on a phone. Set PUBLIC_BASE_URL (or start ngrok) and reopen this panel.
            </p>
          )}
        </div>
      )}

      {loading && <p className="muted">Loading…</p>}
      {error && <p className="status-line error">{error}</p>}
      {actionError && (
        <p className="status-line error">
          {actionError}{' '}
          <button className="secondary" onClick={() => setActionError(null)} style={{ padding: '0 6px', fontSize: 11 }}>✕</button>
        </p>
      )}

      {!loading && !error && (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>Date</th>
                <th>Name</th>
                <th>CNIC</th>
                <th>Phone</th>
                <th>Gender</th>
                <th>Qualifications</th>
                <th>Department</th>
                <th>City</th>
                <th>Source</th>
                <th>Remarks</th>
                <th>Scheduled Date</th>
                <th>Appeared Date</th>
                <th>Interviewer</th>
                <th>Status</th>
                <th>Batch</th>
                <th>Acknowledgement</th>
                <th>Appeared on 1st Day</th>
                <th>Graduation Day</th>
                <th>Final Status</th>
                <th>Left/Resign/Terminate</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {displayedSubmissions.length === 0 && (
                <tr>
                  <td colSpan={20} className="muted">
                    {filterByDate || onlyShortlisted ? 'No submissions match the current filters.' : 'No check-in submissions yet.'}
                  </td>
                </tr>
              )}
              {displayedSubmissions.map((s) => (
                <tr key={s.id}>
                  <td style={{ whiteSpace: 'nowrap', fontSize: 12.5 }}>{formatDate(s.createdAt)}</td>
                  <td>{s.name}</td>
                  <td>{s.cnic || <span className="muted">—</span>}</td>
                  <td><a href={`tel:${s.phone}`}>{s.phone}</a></td>
                  <td>{s.gender || <span className="muted">—</span>}</td>
                  <td><TextCell value={s.qualification} onCommit={(v) => updateField(s.id, 'qualification', v)} /></td>
                  <td><TextCell value={s.department} onCommit={(v) => updateField(s.id, 'department', v)} /></td>
                  <td><TextCell value={s.city} onCommit={(v) => updateField(s.id, 'city', v)} /></td>
                  <td><SelectCell value={s.candidateSource} options={CANDIDATE_SOURCE_OPTIONS} onChange={(v) => updateField(s.id, 'candidateSource', v)} /></td>
                  <td><SelectCell value={s.remarks} options={REMARKS_OPTIONS} onChange={(v) => updateField(s.id, 'remarks', v)} /></td>
                  <td><TextCell type="date" value={s.scheduledDate} onCommit={(v) => updateField(s.id, 'scheduledDate', v)} /></td>
                  <td><TextCell type="date" value={s.appearedDate} onCommit={(v) => updateField(s.id, 'appearedDate', v)} /></td>
                  <td><SelectCell value={s.interviewer} options={INTERVIEWER_OPTIONS} onChange={(v) => updateField(s.id, 'interviewer', v)} /></td>
                  <td><SelectCell value={s.status} options={STATUS_OPTIONS} onChange={(v) => updateField(s.id, 'status', v)} /></td>
                  <td><TextCell value={s.batch} onCommit={(v) => updateField(s.id, 'batch', v)} /></td>
                  <td><SelectCell value={s.acknowledgement} options={ACKNOWLEDGEMENT_OPTIONS} onChange={(v) => updateField(s.id, 'acknowledgement', v)} /></td>
                  <td><SelectCell value={s.appearedFirstDay} options={APPEARED_OPTIONS} onChange={(v) => updateField(s.id, 'appearedFirstDay', v)} /></td>
                  <td><SelectCell value={s.graduationDay} options={APPEARED_OPTIONS} onChange={(v) => updateField(s.id, 'graduationDay', v)} /></td>
                  <td><SelectCell value={s.finalStatus} options={FINAL_STATUS_OPTIONS} onChange={(v) => updateField(s.id, 'finalStatus', v)} /></td>
                  <td><SelectCell value={s.leftResignTerminate} options={LEFT_RESIGN_TERMINATE_OPTIONS} onChange={(v) => updateField(s.id, 'leftResignTerminate', v)} /></td>
                  <td>
                    <button
                      className="secondary"
                      style={{ display: 'flex', alignItems: 'center', color: 'var(--danger)' }}
                      title="Permanently delete this submission"
                      onClick={() => deleteSubmission(s.id, s.name)}
                    >
                      <Icon name="trash" size={15} />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
