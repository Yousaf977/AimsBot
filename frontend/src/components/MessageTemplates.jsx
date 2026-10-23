import { useEffect, useState } from 'react';
import { apiFetch } from '../api.js';

// Lets an admin edit the exact wording of the Walk-in Interview invite - the
// message sent the moment a candidate's interview gets scheduled, and reused
// verbatim for reschedule confirmations too (see backend conversation/
// messages.js rescheduleConfirmed). {{placeholders}} get filled in per
// candidate at send time - see backend routes/admin.js GET/PUT
// /message-templates/interview-invite.
export default function MessageTemplates() {
  const [template, setTemplate] = useState('');
  const [defaultTemplate, setDefaultTemplate] = useState('');
  const [placeholders, setPlaceholders] = useState([]);
  const [isCustom, setIsCustom] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState(null);

  function load() {
    setLoading(true);
    apiFetch('/admin/message-templates/interview-invite')
      .then((data) => {
        setDefaultTemplate(data.default);
        setPlaceholders(data.placeholders || []);
        setTemplate(data.template || data.default);
        setIsCustom(!!data.template);
      })
      .catch((err) => setStatusMsg({ ok: false, text: err.message }))
      .finally(() => setLoading(false));
  }

  useEffect(load, []);

  async function handleSave() {
    setSaving(true);
    setStatusMsg(null);
    try {
      await apiFetch('/admin/message-templates/interview-invite', {
        method: 'PUT',
        body: JSON.stringify({ template }),
      });
      setStatusMsg({ ok: true, text: 'Saved - every new interview invite (and reschedule confirmation) will use this wording.' });
      setIsCustom(true);
    } catch (err) {
      setStatusMsg({ ok: false, text: err.message });
    } finally {
      setSaving(false);
    }
  }

  async function handleReset() {
    if (!window.confirm('Reset to the built-in default wording? Your custom version will be lost.')) return;
    setSaving(true);
    setStatusMsg(null);
    try {
      await apiFetch('/admin/message-templates/interview-invite', {
        method: 'PUT',
        body: JSON.stringify({ template: '' }),
      });
      setTemplate(defaultTemplate);
      setIsCustom(false);
      setStatusMsg({ ok: true, text: 'Reset to default.' });
    } catch (err) {
      setStatusMsg({ ok: false, text: err.message });
    } finally {
      setSaving(false);
    }
  }

  if (loading) return <div className="card">Loading…</div>;

  return (
    <div className="card">
      <h2 style={{ margin: 0 }}>Walk-in Interview Invite</h2>
      <p className="muted" style={{ margin: '4px 0 12px' }}>
        This is the message sent the moment a candidate's interview is scheduled - also reused for reschedule
        confirmations. Keep the <code>{'{{placeholder}}'}</code> tokens below exactly as spelled; everything else is
        yours to edit. {isCustom ? 'Currently using your custom wording.' : 'Currently using the built-in default.'}
      </p>

      <label>Available placeholders</label>
      <p style={{ margin: '0 0 12px', lineHeight: 1.8 }}>
        {placeholders.map((p) => (
          <code key={p} style={{ marginRight: 8, background: 'var(--card-bg-alt, #f1f2f4)', padding: '2px 6px', borderRadius: 4 }}>
            {`{{${p}}}`}
          </code>
        ))}
      </p>

      <textarea
        value={template}
        onChange={(e) => setTemplate(e.target.value)}
        rows={18}
        style={{ width: '100%', fontFamily: 'monospace', fontSize: 13 }}
      />

      <div className="button-row">
        <button onClick={handleSave} disabled={saving || !template.trim()}>
          {saving ? 'Saving…' : 'Save'}
        </button>
        <button className="secondary" onClick={handleReset} disabled={saving}>
          Reset to Default
        </button>
      </div>
      {statusMsg && <p className={`status-line ${statusMsg.ok ? 'success' : 'error'}`}>{statusMsg.text}</p>}
    </div>
  );
}
