import { useEffect, useRef, useState } from 'react';
import { apiFetch, apiDownload, apiDownloadPost, saveBlob } from '../api.js';
import { INTERVIEWER_OPTIONS, INTERVIEWER_OPTIONS_BY_OFFICE, getInterviewersForOffice } from '../interviewerOptions.js';

// Interview Evaluation Form - digitizes the real paper "INTERVIEW
// EVALUATION FORM" (AT/REC, updated 10 May 2024) HR fills out DURING a
// candidate's interview. Per explicit instruction, the interviewer picks
// THEMSELVES first (persisted in this browser via localStorage, so they
// don't have to re-pick every visit), then the candidate (sourced from CV
// Database - anyone who filled the public check-in form) - the backend
// (GET .../:id/slot) then decides whether that makes them the "1st" or
// "2nd" interviewer on THIS candidate's form, so two different interviewers
// evaluating the same candidate never overwrite each other's ratings.
//
// Office-scoped exactly like CV Database/Referrals - an ordinary HR login
// only ever sees its own office's candidates. Saving is per-field-group
// (whichever interviewer slot is this browser's), not a single big form
// submit, so partial progress is never lost only because the interviewer
// forgot to click Save before closing the tab... actually it IS a single
// Save button below, per screen - see handleSave.

const CRITERIA = [
  { key: 'jobKnowledge', label: 'Job Knowledge / Experience' },
  { key: 'communication', label: 'Communication / Interpersonal Skills' },
  { key: 'judgement', label: 'Judgement/Initiative/Flexibility' },
  { key: 'motivation', label: 'Motivation / Enthusiasm' },
  { key: 'jobSkills', label: 'Job Skills' },
  { key: 'generalAppearance', label: 'General Appearance' },
  { key: 'overallRating', label: 'Overall Rating/Weightage' },
  { key: 'medicalIssue', label: 'Any Medical Issue?' },
  { key: 'employeeReferrals', label: 'Employee referrals' },
  { key: 'offeredSalary', label: 'Offered Salary' },
];

const RECOMMENDATION_OPTIONS = ['Hire', 'Do Not Hire', 'Shortlist', 'Further Interview'];

const CITIES = ['Faisalabad', 'Lahore', 'Islamabad'];
const INTERVIEWER_SELF_KEY = 'aimsbot_interviewer_self';

function yesNo(value) {
  if (value === true) return 'Yes';
  if (value === false) return 'No';
  return '—';
}

function todayIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const AUTO_GROW_BORDER = '2px solid #000';

// A textarea that grows its own height to fit its content, never scrolling
// internally - used once AutoGrowField below has run out of width to grow
// into and switches to wrapping instead.
function AutoHeightTextarea({ value, onChange, width }) {
  const ref = useRef(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [value]);
  return (
    <textarea
      ref={ref}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      rows={1}
      style={{ width, border: AUTO_GROW_BORDER, borderRadius: 6, padding: '4px 6px', fontSize: 12.5, fontFamily: 'inherit', resize: 'none', overflow: 'hidden' }}
    />
  );
}

// Per explicit instruction: the Weightage/Remarks boxes should widen to fit
// whatever's typed so the whole answer stays readable in one view - width
// grows FIRST, and only once it hits maxWidth (no more room to widen into)
// does it switch to a wrapping textarea that grows taller instead. A plain
// bold black border throughout (also per explicit instruction) - the
// default browser input outline was too faint to notice at a glance.
function AutoGrowField({ value, onChange, minWidth, maxWidth }) {
  const measureRef = useRef(null);
  const [width, setWidth] = useState(minWidth);
  const [multiline, setMultiline] = useState(false);

  useEffect(() => {
    if (multiline) return;
    const span = measureRef.current;
    if (!span) return;
    span.textContent = value || '';
    const needed = span.getBoundingClientRect().width + 22; // padding/border/caret room
    if (needed > maxWidth) {
      setMultiline(true);
      setWidth(maxWidth);
    } else {
      setWidth(Math.max(minWidth, needed));
    }
  }, [value, multiline, minWidth, maxWidth]);

  return (
    <>
      <span ref={measureRef} style={{ position: 'absolute', visibility: 'hidden', whiteSpace: 'pre', fontSize: 12.5 }} />
      {multiline ? (
        <AutoHeightTextarea value={value} onChange={onChange} width={width} />
      ) : (
        <input
          type="text"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          style={{ width, border: AUTO_GROW_BORDER, borderRadius: 6, padding: '4px 6px', fontSize: 12.5 }}
        />
      )}
    </>
  );
}

export default function InterviewEvaluationForm({ session }) {
  const isAdmin = !session || session.role === 'admin';
  const isRestrictedAdmin = session?.role === 'restricted_admin';
  const hasOfficeChoice = isAdmin || isRestrictedAdmin;
  const officeChoices = isAdmin ? CITIES : session?.offices || [];

  const [city, setCity] = useState('');
  const [interviewerSelf, setInterviewerSelf] = useState(() => localStorage.getItem(INTERVIEWER_SELF_KEY) || '');
  const [customInterviewerName, setCustomInterviewerName] = useState('');
  const [customNameDraft, setCustomNameDraft] = useState('');
  const [isCustomMode, setIsCustomMode] = useState(false);

  // Determine which office's interviewers to show
  const activeOfficeForInterviewers = city || (isRestrictedAdmin && session?.offices?.[0]) || '';
  const availableInterviewers = activeOfficeForInterviewers ? getInterviewersForOffice(activeOfficeForInterviewers) : INTERVIEWER_OPTIONS;
  const [candidates, setCandidates] = useState([]);
  const [loadingCandidates, setLoadingCandidates] = useState(true);
  const [selectedId, setSelectedId] = useState('');
  const [detail, setDetail] = useState(null); // { submission, evaluation }
  const [slot, setSlot] = useState(null);
  const [form, setForm] = useState({});
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [savedMsg, setSavedMsg] = useState(null);
  const [selectedForBulk, setSelectedForBulk] = useState(() => new Set());
  const [downloading, setDownloading] = useState(false);

  useEffect(() => {
    if (interviewerSelf) localStorage.setItem(INTERVIEWER_SELF_KEY, interviewerSelf);
    if (customInterviewerName) localStorage.setItem(INTERVIEWER_SELF_KEY, customInterviewerName);
  }, [interviewerSelf, customInterviewerName]);

  function loadCandidates() {
    setLoadingCandidates(true);
    const query = hasOfficeChoice && city ? `?city=${encodeURIComponent(city)}` : '';
    apiFetch(`/admin/interview-evaluations/candidates${query}`)
      .then((data) => setCandidates(data.candidates))
      .catch((err) => setError(err.message))
      .finally(() => setLoadingCandidates(false));
  }

  useEffect(loadCandidates, [city]);

  const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

  // Which slot(s) this interviewer is allowed to fill in - a slot is theirs
  // to use if it's empty OR already carries their own name. Per explicit
  // instruction, the SAME interviewer can fill in BOTH slots on one
  // candidate (e.g. genuinely conducting a second interview themselves) -
  // it is NOT required that a different person does the 2nd interview, so
  // this is deliberately NOT auto-resolved to a single slot server-side
  // anymore; the interviewer picks explicitly (see the slot switcher below),
  // defaulting to whichever makes sense.
  const finalInterviewerName = customInterviewerName || interviewerSelf;
  const evaluationForAvailability = detail?.evaluation;
  const canBeFirst = !evaluationForAvailability?.firstInterviewer || evaluationForAvailability.firstInterviewer === finalInterviewerName;
  const canBeSecond = !evaluationForAvailability?.secondInterviewer || evaluationForAvailability.secondInterviewer === finalInterviewerName;

  function populateFormForSlot(slotValue, evaluationData) {
    const e = evaluationData || {};
    const prefix = slotValue === 'second' ? 'second' : 'first';
    const nextForm = {
      recommendation: e.recommendation || '',
      interviewerTitle: e[`${prefix}InterviewerTitle`] || '',
      signature: e[`${prefix}InterviewerSignature`] || finalInterviewerName,
      date: e[`${prefix}InterviewerDate`] || todayIso(),
    };
    for (const c of CRITERIA) {
      nextForm[`${c.key}Weightage`] = e[`${c.key}${cap(prefix)}Weightage`] || '';
      nextForm[`${c.key}Remarks`] = e[`${c.key}${cap(prefix)}Remarks`] || '';
    }
    setForm(nextForm);
  }

  function chooseSlot(slotValue, evaluationData) {
    setSlot(slotValue);
    populateFormForSlot(slotValue, evaluationData ?? detail?.evaluation);
  }

  useEffect(() => {
    if (!selectedId || !finalInterviewerName) {
      setDetail(null);
      setSlot(null);
      return;
    }
    let cancelled = false;
    // Clear the previous candidate's data so Save can't write it to this one.
    setDetail(null);
    setSlot(null);
    setLoadingDetail(true);
    setError(null);
    setSavedMsg(null);
    apiFetch(`/admin/interview-evaluations/${selectedId}`)
      .then((detailData) => {
        if (cancelled) return; // stale response for a previous candidate/name
        setDetail(detailData);
        const e = detailData.evaluation || {};
        const firstAvailable = !e.firstInterviewer || e.firstInterviewer === finalInterviewerName;
        const secondAvailable = !e.secondInterviewer || e.secondInterviewer === finalInterviewerName;
        // Default: prefer whichever slot is already this interviewer's OWN
        // (so re-opening a candidate they already scored resumes THAT slot,
        // not the other one), else the first empty slot available to them.
        let defaultSlot = null;
        if (e.firstInterviewer === finalInterviewerName) defaultSlot = 'first';
        else if (e.secondInterviewer === finalInterviewerName) defaultSlot = 'second';
        else if (firstAvailable) defaultSlot = 'first';
        else if (secondAvailable) defaultSlot = 'second';
        if (defaultSlot) chooseSlot(defaultSlot, e);
        else setSlot(null); // both slots belong to two OTHER interviewers
      })
      .catch((err) => !cancelled && setError(err.message))
      .finally(() => !cancelled && setLoadingDetail(false));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, finalInterviewerName]);

  function setField(field, value) {
    setForm((prev) => ({ ...prev, [field]: value }));
  }

  async function handleSave() {
    if (!slot) return;
    setSaving(true);
    setError(null);
    setSavedMsg(null);
    const prefix = slot === 'second' ? 'second' : 'first';
    const patch = {
      recommendation: form.recommendation || null,
      [`${prefix}Interviewer`]: finalInterviewerName,
      [`${prefix}InterviewerTitle`]: form.interviewerTitle || null,
      [`${prefix}InterviewerSignature`]: form.signature || null,
      [`${prefix}InterviewerDate`]: form.date || null,
    };
    for (const c of CRITERIA) {
      patch[`${c.key}${cap(prefix)}Weightage`] = form[`${c.key}Weightage`] || null;
      patch[`${c.key}${cap(prefix)}Remarks`] = form[`${c.key}Remarks`] || null;
    }
    try {
      const result = await apiFetch(`/admin/interview-evaluations/${selectedId}`, { method: 'PUT', body: JSON.stringify(patch) });
      setDetail((prev) => ({ ...prev, evaluation: result.evaluation }));
      setSavedMsg('Saved.');
      loadCandidates();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  async function handleDownloadOne(id) {
    setDownloading(true);
    setError(null);
    try {
      const { blob, filename } = await apiDownload(`/admin/interview-evaluations/${id}/export`);
      saveBlob(blob, filename);
    } catch (err) {
      setError(err.message);
    } finally {
      setDownloading(false);
    }
  }

  async function handleDownloadSelected() {
    if (selectedForBulk.size === 0) return;
    setDownloading(true);
    setError(null);
    try {
      const { blob, filename } = await apiDownloadPost('/admin/interview-evaluations/export-bulk', { ids: [...selectedForBulk] });
      saveBlob(blob, filename);
    } catch (err) {
      setError(err.message);
    } finally {
      setDownloading(false);
    }
  }

  function toggleBulk(id) {
    setSelectedForBulk((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  // Per explicit instruction: not-yet-evaluated candidates surface first in
  // the dropdown (a stable sort, so within each group the original newest-
  // first order from the server is preserved), each name badged "New" or
  // "✓ Done" - native <select> options can't be styled/colored, so the
  // badge is just appended to the option's own text.
  const sortedCandidates = candidates
    .slice()
    .sort((a, b) => Number(a.hasEvaluation) - Number(b.hasEvaluation));

  const submission = detail?.submission;
  const evaluation = detail?.evaluation;
  const otherPrefix = slot === 'second' ? 'first' : 'second';
  const otherName = evaluation?.[`${otherPrefix}Interviewer`];
  const otherTitle = evaluation?.[`${otherPrefix}InterviewerTitle`];

  return (
    <div className="card">
      <div className="button-row" style={{ marginTop: 0, justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
        <h2 style={{ margin: 0 }}>Interview Evaluation Form</h2>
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

      <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', margin: '14px 0', alignItems: 'flex-end' }}>
        <div>
          <label>1. Who are you?</label>
          {isCustomMode ? (
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <input
                type="text"
                placeholder="Enter your name"
                value={customNameDraft}
                onChange={(e) => setCustomNameDraft(e.target.value)}
                // Commit on blur/Enter only - each keystroke would refetch and reset the form.
                onBlur={() => setCustomInterviewerName(customNameDraft.trim())}
                onKeyDown={(e) => e.key === 'Enter' && setCustomInterviewerName(customNameDraft.trim())}
                autoFocus
                style={{ padding: '6px 10px', borderRadius: 4, border: '1px solid var(--border)' }}
              />
              <button onClick={() => { setCustomInterviewerName(''); setCustomNameDraft(''); setIsCustomMode(false); setInterviewerSelf(''); }} style={{ padding: '6px 10px' }}>Back</button>
            </div>
          ) : (
            <select value={interviewerSelf} onChange={(e) => {
              if (e.target.value === 'custom') {
                setIsCustomMode(true);
                setCustomInterviewerName('');
                setCustomNameDraft('');
              } else {
                setInterviewerSelf(e.target.value);
                setIsCustomMode(false);
              }
            }}>
              <option value="">Select interviewer</option>
              {availableInterviewers.map((i) => (
                <option key={i} value={i}>{i}</option>
              ))}
              <option value="custom">Custom...</option>
            </select>
          )}
        </div>
        <div>
          <label>2. Candidate</label>
          <select value={selectedId} onChange={(e) => setSelectedId(e.target.value)} disabled={!(interviewerSelf || customInterviewerName) || loadingCandidates}>
            <option value="">{loadingCandidates ? 'Loading…' : 'Select candidate'}</option>
            {sortedCandidates.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}{c.city ? ` (${c.city})` : ''} — {c.hasEvaluation ? '✓ Done' : 'New'}
              </option>
            ))}
          </select>
        </div>
      </div>

      {!finalInterviewerName && <p className="muted">Select who you are to begin.</p>}
      {finalInterviewerName && !selectedId && <p className="muted">Select a candidate to open their evaluation form.</p>}
      {error && <p className="status-line error">{error}</p>}
      {savedMsg && <p className="status-line success">{savedMsg}</p>}
      {loadingDetail && <p className="muted">Loading…</p>}

      {submission && !loadingDetail && (
        <div style={{ marginTop: 10 }}>
          {/* Per explicit instruction: the interviewer needs the candidate's
              own General Information answers visible WHILE filling in the
              evaluation, to cross-check them face to face during the
              interview - not just the name/position, and not hidden behind
              an extra click. */}
          <div style={{ padding: '14px 16px', borderRadius: 10, background: 'var(--accent-soft)', border: '1px solid var(--accent)', marginBottom: 14 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', flexWrap: 'wrap', gap: 8 }}>
              <strong style={{ fontSize: 15 }}>{submission.name}</strong>
              <span className="muted" style={{ fontSize: 12 }}>Submitted {submission.createdAt ? new Date(submission.createdAt).toLocaleString() : '—'}</span>
            </div>
            <table style={{ fontSize: 13, marginTop: 8 }}>
              <tbody>
                <tr><td className="muted">CNIC</td><td>{submission.cnic || '—'}</td><td className="muted">Phone</td><td><a href={`tel:${submission.phone}`}>{submission.phone}</a></td></tr>
                <tr><td className="muted">Date of Birth</td><td>{submission.dateOfBirth || '—'}</td><td className="muted">Age</td><td>{submission.age ?? '—'}</td></tr>
                <tr><td className="muted">Gender</td><td>{submission.gender || '—'}</td><td className="muted">City</td><td>{submission.city || '—'}</td></tr>
                <tr><td className="muted">Email</td><td>{submission.email || '—'}</td><td className="muted">Qualification</td><td>{submission.qualification || '—'}</td></tr>
                <tr><td className="muted">Employment Status</td><td>{submission.employmentStatus || '—'}</td><td className="muted">Department</td><td>{submission.department || '—'}</td></tr>
                {submission.employmentStatus === 'Student' && (
                  <tr><td className="muted">Institute / Degree</td><td colSpan={3}>{submission.studentInstituteDegree || '—'}</td></tr>
                )}
                <tr>
                  <td className="muted">Position Applied</td>
                  <td colSpan={3}>{submission.positionApplied === 'Other' ? submission.positionAppliedOther : submission.positionApplied || '—'}</td>
                </tr>
                <tr><td className="muted">Willing 1-year contract?</td><td>{yesNo(submission.willingContract)}</td><td className="muted">Available 3pm-12am?</td><td>{yesNo(submission.availableTimings)}</td></tr>
                <tr>
                  <td className="muted">Chronic disease?</td>
                  <td colSpan={3}>{yesNo(submission.chronicDisease)}{submission.chronicDisease && submission.chronicDiseaseDetails ? ` - ${submission.chronicDiseaseDetails}` : ''}</td>
                </tr>
                <tr>
                  <td className="muted">Referral</td>
                  <td colSpan={3}>{submission.referralName ? `${submission.referralName} (${submission.referralContact || 'no number'})` : '—'}</td>
                </tr>
                <tr><td className="muted">Signed as</td><td colSpan={3}>{submission.signatureName || '—'}</td></tr>
              </tbody>
            </table>
            {(evaluation?.firstInterviewer || evaluation?.secondInterviewer) && (
              <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--accent)', fontSize: 12.5 }}>
                {evaluation?.firstInterviewer && (
                  <div>1st Interviewer: {evaluation.firstInterviewer}{evaluation.firstInterviewerTitle ? ` (${evaluation.firstInterviewerTitle})` : ''}</div>
                )}
                {evaluation?.secondInterviewer && (
                  <div>2nd Interviewer: {evaluation.secondInterviewer}{evaluation.secondInterviewerTitle ? ` (${evaluation.secondInterviewerTitle})` : ''}</div>
                )}
              </div>
            )}
          </div>

          {!slot ? (
            <p className="status-line error">
              Both interviewer slots on this candidate's form are already filled by other interviewers
              ({evaluation.firstInterviewer} and {evaluation.secondInterviewer}) - view-only.
            </p>
          ) : (
            <>
              <p className="muted" style={{ marginTop: 0 }}>
                You are filling in as the <strong>{slot === 'second' ? '2nd' : '1st'} Interviewer</strong>
                {otherName && ` (${otherPrefix === 'second' ? '2nd' : '1st'} Interviewer ${otherName} has already scored their column below)`}.
              </p>

              {/* Per explicit instruction: the same interviewer can conduct
                  a second interview themselves - it's not required that a
                  different person fills the 2nd slot. Shown only when this
                  interviewer genuinely has a choice between both slots. */}
              {canBeFirst && canBeSecond && (
                <div className="button-row" style={{ marginTop: 0, marginBottom: 10 }}>
                  <span className="muted" style={{ fontSize: 12.5 }}>Fill in as:</span>
                  <button
                    type="button"
                    className={slot === 'first' ? '' : 'secondary'}
                    style={{ padding: '4px 12px', fontSize: 12.5 }}
                    onClick={() => chooseSlot('first')}
                  >
                    1st Interviewer
                  </button>
                  <button
                    type="button"
                    className={slot === 'second' ? '' : 'secondary'}
                    style={{ padding: '4px 12px', fontSize: 12.5 }}
                    onClick={() => chooseSlot('second')}
                  >
                    2nd Interviewer
                  </button>
                </div>
              )}

              <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', marginBottom: 14 }}>
                <div>
                  <label>Your Title</label>
                  <input type="text" value={form.interviewerTitle || ''} onChange={(e) => setField('interviewerTitle', e.target.value)} placeholder="e.g. HR Manager" />
                </div>
              </div>

              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>Description</th>
                      <th>1st Weightage</th>
                      <th>1st Remarks</th>
                      <th>2nd Weightage</th>
                      <th>2nd Remarks</th>
                    </tr>
                  </thead>
                  <tbody>
                    {CRITERIA.map((c) => {
                      const mine = slot === 'first' ? 'first' : 'second';
                      return (
                        <tr key={c.key}>
                          <td style={{ fontWeight: 600 }}>{c.label}</td>
                          {mine === 'first' ? (
                            <>
                              <td><AutoGrowField minWidth={70} maxWidth={140} value={form[`${c.key}Weightage`] || ''} onChange={(v) => setField(`${c.key}Weightage`, v)} /></td>
                              <td><AutoGrowField minWidth={180} maxWidth={340} value={form[`${c.key}Remarks`] || ''} onChange={(v) => setField(`${c.key}Remarks`, v)} /></td>
                              <td className="muted">{evaluation?.[`${c.key}SecondWeightage`] || '—'}</td>
                              <td className="muted">{evaluation?.[`${c.key}SecondRemarks`] || '—'}</td>
                            </>
                          ) : (
                            <>
                              <td className="muted">{evaluation?.[`${c.key}FirstWeightage`] || '—'}</td>
                              <td className="muted">{evaluation?.[`${c.key}FirstRemarks`] || '—'}</td>
                              <td><AutoGrowField minWidth={70} maxWidth={140} value={form[`${c.key}Weightage`] || ''} onChange={(v) => setField(`${c.key}Weightage`, v)} /></td>
                              <td><AutoGrowField minWidth={180} maxWidth={340} value={form[`${c.key}Remarks`] || ''} onChange={(v) => setField(`${c.key}Remarks`, v)} /></td>
                            </>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', margin: '14px 0' }}>
                <div>
                  <label>Recommendation for HR Department</label>
                  <select value={form.recommendation || ''} onChange={(e) => setField('recommendation', e.target.value)}>
                    <option value="">—</option>
                    {RECOMMENDATION_OPTIONS.map((r) => (
                      <option key={r} value={r}>{r}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label>Your Signature (type your name)</label>
                  <input type="text" value={form.signature || ''} onChange={(e) => setField('signature', e.target.value)} />
                </div>
                <div>
                  <label>Date</label>
                  <input type="date" value={form.date || ''} onChange={(e) => setField('date', e.target.value)} />
                </div>
              </div>

              <div className="button-row">
                <button onClick={handleSave} disabled={saving}>{saving ? 'Saving…' : 'Save Evaluation'}</button>
                <button className="secondary" onClick={() => handleDownloadOne(selectedId)} disabled={downloading}>
                  ⬇ Download This Candidate's Form
                </button>
              </div>
            </>
          )}
        </div>
      )}

      <h3 style={{ marginTop: 28 }}>Download Multiple (select, then download one .zip)</h3>
      <p className="muted" style={{ marginTop: 0 }}>
        Each candidate still comes out as its own separate, printable file inside the .zip - one per person's file.
      </p>
      <div className="button-row" style={{ marginTop: 0 }}>
        <button className="secondary" onClick={handleDownloadSelected} disabled={downloading || selectedForBulk.size === 0}>
          {downloading ? 'Downloading…' : `⬇ Download Selected (${selectedForBulk.size})`}
        </button>
      </div>
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th></th>
              <th>Name</th>
              <th>City</th>
              <th>Position Applied</th>
            </tr>
          </thead>
          <tbody>
            {candidates.length === 0 && (
              <tr><td colSpan={4} className="muted">No candidates yet.</td></tr>
            )}
            {candidates.map((c) => (
              <tr key={c.id}>
                <td><input type="checkbox" checked={selectedForBulk.has(c.id)} onChange={() => toggleBulk(c.id)} /></td>
                <td>{c.name}</td>
                <td>{c.city || <span className="muted">—</span>}</td>
                <td>{c.positionApplied === 'Other' ? c.positionAppliedOther : c.positionApplied || <span className="muted">—</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
