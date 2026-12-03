import { useEffect, useRef, useState } from 'react';
import { apiFetch } from '../api.js';

const CITIES = ['Faisalabad', 'Lahore', 'Islamabad'];

let keySeq = 0;
const newKey = () => `r${++keySeq}`;

// Strips editor-only fields before anything is sent to the server.
function toPayload(knowledge, version, roleRenames) {
  const openRoles = knowledge.openRoles.map(({ _key, ...r }) => ({ ...r, title: (r.title || '').trim() }));
  return { ...knowledge, openRoles, _version: version, _roleRenames: roleRenames };
}

// Every per-office x per-position field the bot uses (see backend
// knowledge/companyKnowledge.js roleTerms). Blank = falls back to the
// position default / company default shown as the placeholder.
const ROLE_FIELDS = [
  { field: 'salary', label: 'Salary (PKR)', type: 'number' },
  { field: 'workingHours', label: 'Shift / Working Hours', type: 'text' },
  { field: 'interviewWindow', label: 'Walk-in Interview Timing', type: 'text' },
  { field: 'jobDetails', label: 'Job Details / Campaign ({{jobDetails}})', type: 'textarea' },
  { field: 'requirements', label: 'Requirements / Eligibility ({{requirements}})', type: 'textarea' },
];

export default function CompanyInfoEditor() {
  const [knowledge, setKnowledge] = useState(null);
  const [version, setVersion] = useState(0);
  const [loadError, setLoadError] = useState(null);
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState(null);
  const [conflict, setConflict] = useState(false);
  const [dirty, setDirty] = useState(false);
  // Title each position had when loaded, keyed by its stable editor key -
  // lets the server move position-specific message templates on rename.
  const originalTitles = useRef({});

  function applyLoaded(data) {
    const openRoles = (data.openRoles || []).map((r) => ({ ...r, _key: newKey() }));
    originalTitles.current = Object.fromEntries(openRoles.map((r) => [r._key, r.title]));
    setKnowledge({ ...data, openRoles });
    setVersion(data._version || 0);
    setDirty(false);
    setConflict(false);
  }

  function load() {
    setLoadError(null);
    apiFetch('/admin/company-info').then(applyLoaded).catch((err) => setLoadError(err.message));
  }

  useEffect(load, []);

  // Warn before leaving with unsaved edits.
  useEffect(() => {
    if (!dirty) return undefined;
    const handler = (e) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [dirty]);

  function edit(updater) {
    setKnowledge(updater);
    setDirty(true);
  }

  function updateOffice(city, field, value) {
    edit((prev) => ({
      ...prev,
      offices: { ...prev.offices, [city]: { ...prev.offices[city], [field]: value } },
    }));
  }

  // One field for ONE position at ONE office (offices[city].roles[title]).
  function updateOfficeRole(city, title, field, value) {
    edit((prev) => {
      const office = prev.offices[city] || {};
      const roles = { ...(office.roles || {}) };
      roles[title] = { ...(roles[title] || {}), [field]: value };
      return { ...prev, offices: { ...prev.offices, [city]: { ...office, roles } } };
    });
  }

  function updateOpenRole(index, field, value) {
    edit((prev) => {
      const openRoles = [...prev.openRoles];
      const oldTitle = openRoles[index].title;
      openRoles[index] = { ...openRoles[index], [field]: value };
      let offices = prev.offices;
      // Renaming a position carries its per-office details along with it
      // (they're keyed by title) instead of silently dropping them.
      if (field === 'title' && oldTitle && value && oldTitle !== value) {
        offices = { ...prev.offices };
        for (const city of Object.keys(offices)) {
          const roles = offices[city]?.roles;
          if (roles && roles[oldTitle] && !roles[value]) {
            const { [oldTitle]: moved, ...rest } = roles;
            offices[city] = { ...offices[city], roles: { ...rest, [value]: moved } };
          }
        }
      }
      return { ...prev, openRoles, offices };
    });
  }

  function addOpenRole() {
    edit((prev) => ({
      ...prev,
      openRoles: [...prev.openRoles, { title: '', shortName: '', englishLevel: '', _key: newKey() }],
    }));
  }

  function removeOpenRole(index) {
    const role = knowledge.openRoles[index];
    if (role.title && !window.confirm(`Remove the position "${role.title}"? The bot will stop offering it in every city.`)) return;
    edit((prev) => ({ ...prev, openRoles: prev.openRoles.filter((_, i) => i !== index) }));
  }

  function validate() {
    const titles = knowledge.openRoles.map((r) => (r.title || '').trim());
    if (!titles.length) return 'Add at least one position.';
    if (titles.some((t) => !t)) return 'Every position needs a job title (or remove the empty one).';
    const lower = titles.map((t) => t.toLowerCase());
    if (new Set(lower).size !== lower.length) return 'Two positions have the same title - each title must be unique.';
    if (!(Number(knowledge.basicSalary) >= 0)) return 'Default basic salary must be a number.';
    for (const city of CITIES) {
      for (const t of titles) {
        const s = knowledge.offices[city]?.roles?.[t]?.salary;
        if (s !== undefined && s !== '' && !(Number(s) >= 0)) return `${city} - ${t}: salary must be a number.`;
      }
    }
    return null;
  }

  async function handleSave() {
    const problem = validate();
    if (problem) {
      setStatusMsg({ ok: false, text: problem });
      return;
    }
    const roleRenames = {};
    for (const r of knowledge.openRoles) {
      const orig = originalTitles.current[r._key];
      if (orig && orig !== r.title.trim()) roleRenames[orig] = r.title.trim();
    }
    setSaving(true);
    setStatusMsg(null);
    try {
      const updated = await apiFetch('/admin/company-info', {
        method: 'PUT',
        body: JSON.stringify(toPayload(knowledge, version, roleRenames)),
      });
      applyLoaded(updated);
      setStatusMsg({ ok: true, text: 'Saved. The bot uses these values from the very next message.' });
    } catch (err) {
      if (err.status === 409) setConflict(true);
      setStatusMsg({ ok: false, text: err.message });
    } finally {
      setSaving(false);
    }
  }

  if (loadError) {
    return (
      <div className="card">
        <p className="status-line error">{loadError}</p>
        <button onClick={load}>Retry</button>
      </div>
    );
  }
  if (!knowledge) return <div className="card">Loading…</div>;

  const namedRoles = knowledge.openRoles.filter((r) => r.title && r.title.trim());

  return (
    <div className="card">
      <h2>Company Info Editor</h2>
      <p className="muted" style={{ marginTop: 0 }}>
        Everything here is read live by the bot - addresses, numbers, salary, timings and positions change in candidate
        messages from the next message, no code change needed.
        {knowledge._updatedBy ? ` Last saved by ${knowledge._updatedBy}.` : ''}
      </p>

      {conflict && (
        <div className="card" style={{ background: 'var(--danger-soft, #fdecec)', marginBottom: 12 }}>
          <strong>Someone else saved Company Info while you were editing.</strong>
          <p style={{ margin: '4px 0 8px' }}>
            Your changes were not saved, so nothing of theirs was overwritten. Reload the latest values, then re-apply
            your edits.
          </p>
          <button onClick={load}>Reload latest</button>
        </div>
      )}

      <h3 style={{ marginTop: 20 }}>Open Positions (currently hiring for)</h3>
      <p className="muted" style={{ margin: '0 0 8px', fontSize: 12.5 }}>
        Set which city hires each position, and its salary, timings, details and requirements per city, in the Offices
        section below.
      </p>
      {knowledge.openRoles.map((role, i) => (
        <div key={role._key} className="office-mini-card" style={{ marginBottom: 12 }}>
          <div className="button-row" style={{ marginTop: 0, justifyContent: 'space-between' }}>
            <h4 style={{ margin: 0 }}>Position {i + 1}</h4>
            {knowledge.openRoles.length > 1 && (
              <button className="secondary" onClick={() => removeOpenRole(i)}>Remove</button>
            )}
          </div>
          <div className="field-row">
            <div>
              <label>Job Title</label>
              <input type="text" value={role.title} onChange={(e) => updateOpenRole(i, 'title', e.target.value)} />
            </div>
            <div>
              <label>English Level Required (optional)</label>
              <input
                type="text"
                value={role.englishLevel || ''}
                onChange={(e) => updateOpenRole(i, 'englishLevel', e.target.value)}
                placeholder="e.g. Intermediate"
              />
            </div>
          </div>
          <div className="field-row">
            <div>
              <label>Default Job Details (all cities)</label>
              <textarea
                rows={2}
                value={role.jobDetails || ''}
                onChange={(e) => updateOpenRole(i, 'jobDetails', e.target.value)}
                placeholder="e.g. UK outbound campaign B2B — good English communication is required."
              />
            </div>
            <div>
              <label>Default Requirements (all cities)</label>
              <textarea
                rows={2}
                value={role.requirements || ''}
                onChange={(e) => updateOpenRole(i, 'requirements', e.target.value)}
                placeholder="e.g. Age 18-35, Intermediate or above"
              />
            </div>
          </div>
        </div>
      ))}
      <div className="button-row" style={{ marginTop: 0 }}>
        <button className="secondary" onClick={addOpenRole}>+ Add Position</button>
      </div>

      <h3 style={{ marginTop: 20 }}>General Hiring Requirements / Eligibility</h3>
      <p className="muted" style={{ margin: '0 0 6px', fontSize: 12.5 }}>
        Used when a candidate asks e.g. "minimum age to apply?". Leave blank and the bot forwards such questions to HR
        instead of guessing.
      </p>
      <textarea
        rows={2}
        value={knowledge.hiringRequirements || ''}
        onChange={(e) => edit((p) => ({ ...p, hiringRequirements: e.target.value }))}
        placeholder="e.g. Minimum age 18, Intermediate or above, good English communication."
      />

      <h3 style={{ marginTop: 20 }}>Default Basic Salary (used when an office has no salary set for a position)</h3>
      <div className="field-row">
        <div>
          <label>Basic Salary (PKR)</label>
          <input
            type="number"
            min="0"
            value={knowledge.basicSalary}
            onChange={(e) => edit((p) => ({ ...p, basicSalary: e.target.value === '' ? '' : Number(e.target.value) }))}
          />
        </div>
        <div>
          <label>Note appended after the salary figure</label>
          <input
            type="text"
            value={knowledge.basicSalaryNote}
            onChange={(e) => edit((p) => ({ ...p, basicSalaryNote: e.target.value }))}
          />
        </div>
      </div>

      <h3 style={{ marginTop: 20 }}>Default Working Hours (used when an office has no working hours set for a position)</h3>
      <input
        type="text"
        value={knowledge.workingHours}
        onChange={(e) => edit((p) => ({ ...p, workingHours: e.target.value }))}
      />

      <h3 style={{ marginTop: 20 }}>Website (shown in interview invite messages)</h3>
      <input
        type="text"
        value={knowledge.website || ''}
        onChange={(e) => edit((p) => ({ ...p, website: e.target.value }))}
      />

      <h3 style={{ marginTop: 20 }}>Offices</h3>
      <div className="grid-cards">
        {CITIES.map((city) => {
          const office = knowledge.offices[city] || {};
          return (
            <div key={city} className="card" style={{ marginBottom: 0 }}>
              <h3>{city}</h3>
              <label>Address</label>
              <textarea rows={2} value={office.address || ''} onChange={(e) => updateOffice(city, 'address', e.target.value)} />
              <label>Landline</label>
              <input type="text" value={office.landline || ''} onChange={(e) => updateOffice(city, 'landline', e.target.value)} />
              <label>
                HR Contact Number <span className="muted">(sent to candidates as "HR Contact Number")</span>
              </label>
              <input
                type="text"
                value={office.callNumber || ''}
                onChange={(e) => updateOffice(city, 'callNumber', e.target.value)}
                placeholder="e.g. +92 300 0000000"
              />
              <label>Office WhatsApp</label>
              <input type="text" value={office.whatsapp || ''} onChange={(e) => updateOffice(city, 'whatsapp', e.target.value)} />
              <label>Email</label>
              <input type="text" value={office.email || ''} onChange={(e) => updateOffice(city, 'email', e.target.value)} />
              <label>Interview Window (default for all positions)</label>
              <input
                type="text"
                value={office.interviewWindow || ''}
                onChange={(e) => updateOffice(city, 'interviewWindow', e.target.value)}
                placeholder="e.g. 4:00 PM to 11:00 PM"
              />
              <label>Google Maps Link (optional)</label>
              <input
                type="text"
                value={office.mapsLink || ''}
                onChange={(e) => updateOffice(city, 'mapsLink', e.target.value)}
                placeholder="https://goo.gl/maps/..."
              />

              <div style={{ marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--border)' }}>
                <strong style={{ fontSize: 13 }}>{city} - Hiring details</strong>
                <p className="muted" style={{ fontSize: 11.5, margin: '2px 0 8px' }}>
                  Per position at {city}. Blank fields use the default shown in grey.
                </p>
                {namedRoles.length === 0 && <p className="muted" style={{ fontSize: 12 }}>Add a position above first.</p>}
                {namedRoles.map((role) => {
                  const terms = office.roles?.[role.title] || {};
                  const hiring = terms.hiring !== false;
                  const defaults = {
                    salary: role.salary || knowledge.basicSalary,
                    workingHours: role.workingHours || knowledge.workingHours,
                    interviewWindow: office.interviewWindow,
                    jobDetails: role.jobDetails,
                    requirements: role.requirements || knowledge.hiringRequirements,
                  };
                  return (
                    <div key={role._key} className="office-mini-card" style={{ marginBottom: 10, opacity: hiring ? 1 : 0.7 }}>
                      <div className="button-row" style={{ marginTop: 0, justifyContent: 'space-between', alignItems: 'center' }}>
                        <div style={{ fontSize: 12.5, fontWeight: 600 }}>{role.title}</div>
                        <label style={{ display: 'flex', gap: 6, alignItems: 'center', margin: 0, fontSize: 12 }}>
                          <input
                            type="checkbox"
                            style={{ width: 'auto' }}
                            checked={hiring}
                            onChange={(e) => updateOfficeRole(city, role.title, 'hiring', e.target.checked)}
                          />
                          Hiring at {city}
                        </label>
                      </div>
                      {!hiring && (
                        <p className="muted" style={{ fontSize: 11.5, margin: '4px 0' }}>
                          Not offered to {city} candidates.
                        </p>
                      )}
                      {hiring &&
                        ROLE_FIELDS.map(({ field, label, type }) => {
                          const value = terms[field] ?? '';
                          const placeholder = defaults[field] ? `Default: ${defaults[field]}` : 'Not set';
                          return (
                            <div key={field}>
                              <label>{label}</label>
                              {type === 'textarea' ? (
                                <textarea
                                  rows={2}
                                  value={value}
                                  placeholder={placeholder}
                                  onChange={(e) => updateOfficeRole(city, role.title, field, e.target.value)}
                                />
                              ) : (
                                <input
                                  type={type}
                                  min={type === 'number' ? '0' : undefined}
                                  value={value}
                                  placeholder={placeholder}
                                  onChange={(e) =>
                                    updateOfficeRole(
                                      city,
                                      role.title,
                                      field,
                                      type === 'number' ? (e.target.value ? Number(e.target.value) : '') : e.target.value
                                    )
                                  }
                                />
                              )}
                            </div>
                          );
                        })}
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      <div className="button-row">
        <button onClick={handleSave} disabled={saving || !dirty}>{saving ? 'Saving…' : dirty ? 'Save All' : 'Saved'}</button>
        {dirty && <span className="muted" style={{ alignSelf: 'center' }}>Unsaved changes</span>}
      </div>
      {statusMsg && <p className={`status-line ${statusMsg.ok ? 'success' : 'error'}`}>{statusMsg.text}</p>}
    </div>
  );
}
