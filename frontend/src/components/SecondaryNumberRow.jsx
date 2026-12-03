import { useState } from 'react';
import { apiFetch } from '../api.js';

// One connected secondary WhatsApp number inside an OfficeCard - mirrors the
// office's own Phone Number ID/Access Token/WABA ID/Test/Subscribe fields,
// scoped to just this one extra number. Saving/testing here never touches
// the office's primary credentials.
// canManage: Save/Remove hit root-admin-only routes; Test/Subscribe don't.
export default function SecondaryNumberRow({ city, number, onChanged, canManage = false }) {
  const [accessToken, setAccessToken] = useState('');
  const [label, setLabel] = useState(number.label || '');
  const [wabaId, setWabaId] = useState(number.wabaId || '');
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [subscribing, setSubscribing] = useState(false);
  const [checking, setChecking] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [statusMsg, setStatusMsg] = useState(null);
  const [wabaStatusMsg, setWabaStatusMsg] = useState(null);

  async function handleSave() {
    setSaving(true);
    setStatusMsg(null);
    try {
      await apiFetch(`/admin/offices/${city}/secondary-numbers`, {
        method: 'POST',
        body: JSON.stringify({
          phoneNumberId: number.phoneNumberId,
          accessToken: accessToken || undefined,
          label,
          wabaId,
        }),
      });
      setAccessToken('');
      setStatusMsg({ ok: true, text: 'Saved.' });
      onChanged();
    } catch (err) {
      setStatusMsg({ ok: false, text: err.message });
    } finally {
      setSaving(false);
    }
  }

  async function handleTest() {
    setTesting(true);
    setStatusMsg(null);
    try {
      const result = await apiFetch(`/admin/offices/${city}/secondary-numbers/${number.phoneNumberId}/test`, { method: 'POST' });
      setStatusMsg(result.ok ? { ok: true, text: `Verified as "${result.displayName}".` } : { ok: false, text: result.error });
    } catch (err) {
      setStatusMsg({ ok: false, text: err.message });
    } finally {
      setTesting(false);
    }
  }

  async function handleSubscribe() {
    setSubscribing(true);
    setWabaStatusMsg(null);
    try {
      const result = await apiFetch(`/admin/offices/${city}/secondary-numbers/${number.phoneNumberId}/subscribe-waba`, { method: 'POST' });
      setWabaStatusMsg(
        result.ok
          ? { ok: true, text: 'App subscribed to this WABA - real messages on this number will now reach the webhook.' }
          : { ok: false, text: result.error }
      );
    } catch (err) {
      setWabaStatusMsg({ ok: false, text: err.message });
    } finally {
      setSubscribing(false);
    }
  }

  async function handleCheckSubscriptions() {
    setChecking(true);
    setWabaStatusMsg(null);
    try {
      const result = await apiFetch(`/admin/offices/${city}/secondary-numbers/${number.phoneNumberId}/waba-subscriptions`);
      setWabaStatusMsg(
        result.ok
          ? { ok: true, text: result.apps.length ? `Currently subscribed apps: ${result.apps.join(', ')}` : 'No apps subscribed yet.' }
          : { ok: false, text: result.error }
      );
    } catch (err) {
      setWabaStatusMsg({ ok: false, text: err.message });
    } finally {
      setChecking(false);
    }
  }

  async function handleRemove() {
    setRemoving(true);
    try {
      await apiFetch(`/admin/offices/${city}/secondary-numbers/${number.phoneNumberId}`, { method: 'DELETE' });
      onChanged();
    } catch (err) {
      setStatusMsg({ ok: false, text: err.message });
      setRemoving(false);
    }
  }

  return (
    <div className="card" style={{ background: 'var(--card-bg-alt, #f7f8fa)', marginTop: 10 }}>
      <div className="button-row" style={{ marginTop: 0, justifyContent: 'space-between' }}>
        <strong>{number.phoneNumberId}{!canManage && number.label ? ` - ${number.label}` : ''}</strong>
        {canManage && (
          <button className="secondary" onClick={handleRemove} disabled={removing} style={{ padding: '2px 8px' }}>
            {removing ? 'Removing…' : 'Remove'}
          </button>
        )}
      </div>

      {canManage && (
        <>
          <label>Label</label>
          <input type="text" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="e.g. a business name" />

          <label>Access Token {number.hasAccessToken && <span className="muted">(current: {number.accessToken})</span>}</label>
          <input
            type="password"
            value={accessToken}
            onChange={(e) => setAccessToken(e.target.value)}
            placeholder={number.hasAccessToken ? 'Leave blank to keep existing token' : 'Paste access token'}
          />

          <label style={{ marginTop: 8 }}>WhatsApp Business Account ID</label>
          <input type="text" value={wabaId} onChange={(e) => setWabaId(e.target.value)} placeholder="e.g. 1546713093368482" />
        </>
      )}
      {!canManage && wabaId && <p className="muted" style={{ margin: '6px 0 0' }}>WABA: {wabaId}</p>}

      <div className="button-row">
        {canManage && <button onClick={handleSave} disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>}
        <button className="secondary" onClick={handleTest} disabled={testing}>
          {testing ? 'Testing…' : 'Test Connection'}
        </button>
      </div>
      {statusMsg && <p className={`status-line ${statusMsg.ok ? 'success' : 'error'}`}>{statusMsg.text}</p>}

      <div className="button-row">
        <button className="secondary" onClick={handleSubscribe} disabled={subscribing || !wabaId}>
          {subscribing ? 'Subscribing…' : 'Subscribe App to WABA'}
        </button>
        <button className="secondary" onClick={handleCheckSubscriptions} disabled={checking || !wabaId}>
          {checking ? 'Checking…' : 'Check Subscriptions'}
        </button>
      </div>
      {wabaStatusMsg && <p className={`status-line ${wabaStatusMsg.ok ? 'success' : 'error'}`}>{wabaStatusMsg.text}</p>}
    </div>
  );
}
