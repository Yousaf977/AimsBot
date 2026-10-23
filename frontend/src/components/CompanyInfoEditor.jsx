import { useEffect, useState } from 'react';
import { apiFetch } from '../api.js';

const CITIES = ['Faisalabad', 'Lahore', 'Islamabad'];

export default function CompanyInfoEditor() {
  const [knowledge, setKnowledge] = useState(null);
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState(null);

  useEffect(() => {
    apiFetch('/admin/company-info').then(setKnowledge);
  }, []);

  function updateOffice(city, field, value) {
    setKnowledge((prev) => ({
      ...prev,
      offices: { ...prev.offices, [city]: { ...prev.offices[city], [field]: value } },
    }));
  }

  // Salary / working hours for ONE role at ONE office. Stored per office
  // (offices[city].roles[title]) so each office can pay the same role
  // differently - see backend knowledge/companyKnowledge.js roleTerms.
  function updateOfficeRole(city, title, field, value) {
    setKnowledge((prev) => {
      const office = prev.offices[city] || {};
      const roles = { ...(office.roles || {}) };
      roles[title] = { ...(roles[title] || {}), [field]: value };
      return { ...prev, offices: { ...prev.offices, [city]: { ...office, roles } } };
    });
  }

  function updateOpenRole(index, field, value) {
    setKnowledge((prev) => {
      const openRoles = [...prev.openRoles];
      openRoles[index] = { ...openRoles[index], [field]: value };
      return { ...prev, openRoles };
    });
  }

  function addOpenRole() {
    setKnowledge((prev) => ({
      ...prev,
      openRoles: [...prev.openRoles, { title: '', shortName: '', englishLevel: '' }],
    }));
  }

  function removeOpenRole(index) {
    setKnowledge((prev) => ({
      ...prev,
      openRoles: prev.openRoles.filter((_, i) => i !== index),
    }));
  }

  async function handleSave() {
    if (knowledge.openRoles.some((r) => !r.title.trim())) {
      setStatusMsg({ ok: false, text: 'Every role needs a job title (or remove the empty one).' });
      return;
    }

    setSaving(true);
    setStatusMsg(null);
    try {
      const updated = await apiFetch('/admin/company-info', {
        method: 'PUT',
        body: JSON.stringify(knowledge),
      });
      setKnowledge(updated);
      setStatusMsg({ ok: true, text: 'Saved. The bot will use these values on the next message.' });
    } catch (err) {
      setStatusMsg({ ok: false, text: err.message });
    } finally {
      setSaving(false);
    }
  }

  if (!knowledge) return <div className="card">Loading…</div>;

  const namedRoles = knowledge.openRoles.filter((r) => r.title && r.title.trim());

  return (
    <div className="card">
      <h2>Company Info Editor</h2>

      <h3 style={{ marginTop: 20 }}>Open Roles (currently hiring for)</h3>
      <p className="muted" style={{ margin: '0 0 8px', fontSize: 12.5 }}>
        Set each role's salary and working hours per office in the Offices section below.
      </p>
      {knowledge.openRoles.map((role, i) => (
        <div key={i} className="office-mini-card" style={{ marginBottom: 12 }}>
          <div className="button-row" style={{ marginTop: 0, justifyContent: 'space-between' }}>
            <h4 style={{ margin: 0 }}>Role {i + 1}</h4>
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
        </div>
      ))}
      <div className="button-row" style={{ marginTop: 0 }}>
        <button className="secondary" onClick={addOpenRole}>+ Add Role</button>
      </div>

      <h3 style={{ marginTop: 20 }}>Default Basic Salary (used when an office has no salary set for a role)</h3>
      <div className="field-row">
        <div>
          <label>Basic Salary (PKR)</label>
          <input
            type="number"
            value={knowledge.basicSalary}
            onChange={(e) => setKnowledge({ ...knowledge, basicSalary: Number(e.target.value) })}
          />
        </div>
        <div>
          <label>Note appended after the salary figure</label>
          <input
            type="text"
            value={knowledge.basicSalaryNote}
            onChange={(e) => setKnowledge({ ...knowledge, basicSalaryNote: e.target.value })}
          />
        </div>
      </div>

      <h3 style={{ marginTop: 20 }}>Default Working Hours (used when an office has no working hours set for a role)</h3>
      <input
        type="text"
        value={knowledge.workingHours}
        onChange={(e) => setKnowledge({ ...knowledge, workingHours: e.target.value })}
      />

      <h3 style={{ marginTop: 20 }}>Website (shown in interview invite messages)</h3>
      <input
        type="text"
        value={knowledge.website || ''}
        onChange={(e) => setKnowledge({ ...knowledge, website: e.target.value })}
      />

      <h3 style={{ marginTop: 20 }}>Offices</h3>
      <div className="grid-cards">
        {CITIES.map((city) => (
          <div key={city} className="card" style={{ marginBottom: 0 }}>
            <h3>{city}</h3>
            <label>Address</label>
            <textarea
              rows={2}
              value={knowledge.offices[city].address}
              onChange={(e) => updateOffice(city, 'address', e.target.value)}
            />
            <label>Landline</label>
            <input type="text" value={knowledge.offices[city].landline} onChange={(e) => updateOffice(city, 'landline', e.target.value)} />
            <label>WhatsApp</label>
            <input type="text" value={knowledge.offices[city].whatsapp} onChange={(e) => updateOffice(city, 'whatsapp', e.target.value)} />
            <label>Email</label>
            <input type="text" value={knowledge.offices[city].email} onChange={(e) => updateOffice(city, 'email', e.target.value)} />
            <label>Interview Window</label>
            <input
              type="text"
              value={knowledge.offices[city].interviewWindow || ''}
              onChange={(e) => updateOffice(city, 'interviewWindow', e.target.value)}
              placeholder="e.g. 4:00 PM to 11:00 PM"
            />
            <label>Google Maps Link (optional)</label>
            <input
              type="text"
              value={knowledge.offices[city].mapsLink || ''}
              onChange={(e) => updateOffice(city, 'mapsLink', e.target.value)}
              placeholder="https://goo.gl/maps/..."
            />

            <div style={{ marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--border)' }}>
              <strong style={{ fontSize: 13 }}>{city} - Hiring details</strong>
              <p className="muted" style={{ fontSize: 11.5, margin: '2px 0 8px' }}>
                Salary and working hours offered at {city} for each role.
              </p>
              {namedRoles.length === 0 && <p className="muted" style={{ fontSize: 12 }}>Add a role above first.</p>}
              {namedRoles.map((role) => {
                const terms = knowledge.offices[city].roles?.[role.title] || {};
                return (
                  <div key={role.title} style={{ marginBottom: 10 }}>
                    <div style={{ fontSize: 12.5, fontWeight: 600 }}>{role.title}</div>
                    <label>Salary (PKR)</label>
                    <input
                      type="number"
                      value={terms.salary ?? ''}
                      onChange={(e) => updateOfficeRole(city, role.title, 'salary', e.target.value ? Number(e.target.value) : '')}
                      placeholder={`Default: PKR ${knowledge.basicSalary}`}
                    />
                    <label>Working Hours</label>
                    <input
                      type="text"
                      value={terms.workingHours || ''}
                      onChange={(e) => updateOfficeRole(city, role.title, 'workingHours', e.target.value)}
                      placeholder={`Default: ${knowledge.workingHours}`}
                    />
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>

      <div className="button-row">
        <button onClick={handleSave} disabled={saving}>{saving ? 'Saving…' : 'Save All'}</button>
      </div>
      {statusMsg && <p className={`status-line ${statusMsg.ok ? 'success' : 'error'}`}>{statusMsg.text}</p>}
    </div>
  );
}
