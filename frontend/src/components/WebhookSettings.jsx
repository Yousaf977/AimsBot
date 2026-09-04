import { useEffect, useState } from 'react';
import { apiFetch } from '../api.js';

export default function WebhookSettings() {
  const [verifyToken, setVerifyToken] = useState('');
  const [webhookPath, setWebhookPath] = useState('/api/webhook/whatsapp');
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState(null);
  const [copied, setCopied] = useState(false);

  const webhookUrl = `${window.location.origin}${webhookPath}`;

  useEffect(() => {
    apiFetch('/admin/webhook-settings').then((data) => {
      setVerifyToken(data.verifyToken || '');
      setWebhookPath(data.webhookPath || webhookPath);
    });
  }, []);

  async function handleSave() {
    setSaving(true);
    setStatusMsg(null);
    try {
      await apiFetch('/admin/webhook-settings', {
        method: 'PUT',
        body: JSON.stringify({ verifyToken }),
      });
      setStatusMsg({ ok: true, text: 'Saved. Remember to also update this token in the Meta Developer Console.' });
    } catch (err) {
      setStatusMsg({ ok: false, text: err.message });
    } finally {
      setSaving(false);
    }
  }

  function handleCopy() {
    navigator.clipboard.writeText(webhookUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  return (
    <div className="card">
      <h2>Shared Webhook Settings</h2>

      <label>Webhook URL (paste this into the Meta Developer Console)</label>
      <div className="webhook-url-box">
        <code>{webhookUrl}</code>
        <button className="secondary" onClick={handleCopy}>{copied ? 'Copied!' : 'Copy'}</button>
      </div>

      <label>Verify Token</label>
      <input type="text" value={verifyToken} onChange={(e) => setVerifyToken(e.target.value)} />

      <div className="button-row">
        <button onClick={handleSave} disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
      </div>
      {statusMsg && <p className={`status-line ${statusMsg.ok ? 'success' : 'error'}`}>{statusMsg.text}</p>}
    </div>
  );
}
