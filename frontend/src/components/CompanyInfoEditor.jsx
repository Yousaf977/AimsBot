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
      openRoles: [...prev.openRoles, { title: '', shortName: '', englishLevel: '', salary: '', workingHours: '' }],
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

  return (
    <div className="card">
      <h2>Company Info Editor</h2>

      <h3 style={{ marginTop: 20 }}>Open Roles (currently hiring for)</h3>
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
          <div className="field-row">
            <div>
              <label>Salary for this role (PKR, optional)</label>
              <input
                type="number"
                value={role.salary || ''}
                onChange={(e) => updateOpenRole(i, 'salary', e.target.value ? Number(e.target.value) : '')}
                placeholder={`Leave blank to use the default (PKR ${knowledge.basicSalary})`}
              />
            </div>
            <div>
              <label>Working Hours for this role (optional)</label>
              <input
                type="text"
                value={role.workingHours || ''}
                onChange={(e) => updateOpenRole(i, 'workingHours', e.target.value)}
                placeholder={`Leave blank to use the default (${knowledge.workingHours})`}
              />
            </div>
          </div>
        </div>
      ))}
      <div className="button-row" style={{ marginTop: 0 }}>
        <button className="secondary" onClick={addOpenRole}>+ Add Role</button>
      </div>

      <h3 style={{ marginTop: 20 }}>Default Basic Salary (used for any role with no salary of its own set above)</h3>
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

      <h3 style={{ marginTop: 20 }}>Default Working Hours (used for any role with no working hours of its own set above)</h3>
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
