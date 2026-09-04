import { useState } from 'react';
import { apiFetch } from '../api.js';

export default function OfficeCard({ office, onChanged }) {
  const [phoneNumberId, setPhoneNumberId] = useState(office.phoneNumberId || '');
  const [accessToken, setAccessToken] = useState('');
  const [wabaId, setWabaId] = useState(office.wabaId || '');
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [subscribing, setSubscribing] = useState(false);
  const [checking, setChecking] = useState(false);
  const [togglingCalling, setTogglingCalling] = useState(false);
  const [togglingBot, setTogglingBot] = useState(false);
  const [statusMsg, setStatusMsg] = useState(null);
  const [wabaStatusMsg, setWabaStatusMsg] = useState(null);
  const [callingStatusMsg, setCallingStatusMsg] = useState(null);
  const [botStatusMsg, setBotStatusMsg] = useState(null);

  async function handleSave() {
    setSaving(true);
    setStatusMsg(null);
    try {
      await apiFetch(`/admin/offices/${office.city}`, {
        method: 'PUT',
        body: JSON.stringify({ phoneNumberId, accessToken: accessToken || undefined, wabaId }),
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
      const result = await apiFetch(`/admin/offices/${office.city}/test`, { method: 'POST' });
      if (result.ok) {
        setStatusMsg({ ok: true, text: `Verified as "${result.displayName}".` });
      } else {
        setStatusMsg({ ok: false, text: result.error });
      }
      onChanged();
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
      const result = await apiFetch(`/admin/offices/${office.city}/subscribe-waba`, { method: 'POST' });
      if (result.ok) {
        setWabaStatusMsg({ ok: true, text: 'App subscribed to this WABA - real messages will now reach the webhook.' });
      } else {
        setWabaStatusMsg({ ok: false, text: result.error });
      }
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
      const result = await apiFetch(`/admin/offices/${office.city}/waba-subscriptions`);
      if (result.ok) {
        setWabaStatusMsg({
          ok: true,
          text: result.apps.length ? `Currently subscribed apps: ${result.apps.join(', ')}` : 'No apps subscribed yet.',
        });
      } else {
        setWabaStatusMsg({ ok: false, text: result.error });
      }
    } catch (err) {
      setWabaStatusMsg({ ok: false, text: err.message });
    } finally {
      setChecking(false);
    }
  }

  async function handleToggleCalling() {
    setTogglingCalling(true);
    setCallingStatusMsg(null);
    try {
      const action = office.callingStatus === 'ENABLED' ? 'disable-calling' : 'enable-calling';
      const result = await apiFetch(`/admin/offices/${office.city}/${action}`, { method: 'POST' });
      if (result.ok) {
        setCallingStatusMsg({ ok: true, text: `Calling ${result.status}.` });
        onChanged();
      } else {
        setCallingStatusMsg({ ok: false, text: result.error });
      }
    } catch (err) {
      setCallingStatusMsg({ ok: false, text: err.message });
    } finally {
      setTogglingCalling(false);
    }
  }

  async function handleToggleBot() {
    setTogglingBot(true);
    setBotStatusMsg(null);
    try {
      const nextEnabled = !office.botEnabled;
      const result = await apiFetch(`/admin/offices/${office.city}/bot-enabled`, {
        method: 'POST',
        body: JSON.stringify({ enabled: nextEnabled }),
      });
      if (result.ok) {
        setBotStatusMsg({ ok: true, text: `Bot ${nextEnabled ? 'enabled' : 'disabled'} for ${office.city}.` });
        onChanged();
      } else {
        setBotStatusMsg({ ok: false, text: result.error });
      }
    } catch (err) {
      setBotStatusMsg({ ok: false, text: err.message });
    } finally {
      setTogglingBot(false);
    }
  }

  return (
    <div className="card">
      <div className="button-row" style={{ marginTop: 0, justifyContent: 'space-between' }}>
        <h3 style={{ margin: 0 }}>{office.city}</h3>
        {office.verified ? (
          <span className="badge success">✅ Verified</span>
        ) : (
          <span className="badge neutral">Not verified</span>
        )}
      </div>
      <p className="muted" style={{ margin: '4px 0 0' }}>{office.displayName}</p>

      <div className="button-row" style={{ marginTop: 12, alignItems: 'center' }}>
        {office.botEnabled ? (
          <span className="badge success">🟢 Bot On</span>
        ) : (
          <span className="badge neutral">⚪ Bot Off</span>
        )}
        <button className="secondary" onClick={handleToggleBot} disabled={togglingBot}>
          {togglingBot ? 'Updating…' : office.botEnabled ? 'Turn Bot Off' : 'Turn Bot On'}
        </button>
      </div>
      {botStatusMsg && (
        <p className={`status-line ${botStatusMsg.ok ? 'success' : 'error'}`}>{botStatusMsg.text}</p>
      )}

      <label>Phone Number ID</label>
      <input type="text" value={phoneNumberId} onChange={(e) => setPhoneNumberId(e.target.value)} placeholder="e.g. 109876543210123" />

      <label>Access Token {office.hasAccessToken && <span className="muted">(current: {office.accessToken})</span>}</label>
      <input
        type="password"
        value={accessToken}
        onChange={(e) => setAccessToken(e.target.value)}
        placeholder={office.hasAccessToken ? 'Leave blank to keep existing token' : 'Paste access token'}
      />

      <div className="button-row">
        <button onClick={handleSave} disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
        <button className="secondary" onClick={handleTest} disabled={testing}>
          {testing ? 'Testing…' : 'Test Connection'}
        </button>
      </div>
      {statusMsg && (
        <p className={`status-line ${statusMsg.ok ? 'success' : 'error'}`}>{statusMsg.text}</p>
      )}

      <label style={{ marginTop: 16 }}>WhatsApp Business Account ID</label>
      <input
        type="text"
        value={wabaId}
        onChange={(e) => setWabaId(e.target.value)}
        placeholder="e.g. 1546713093368482"
      />

      <div className="button-row">
        <button className="secondary" onClick={handleSubscribe} disabled={subscribing || !wabaId}>
          {subscribing ? 'Subscribing…' : 'Subscribe App to WABA'}
        </button>
        <button className="secondary" onClick={handleCheckSubscriptions} disabled={checking || !wabaId}>
          {checking ? 'Checking…' : 'Check Subscriptions'}
        </button>
      </div>
      {wabaStatusMsg && (
        <p className={`status-line ${wabaStatusMsg.ok ? 'success' : 'error'}`}>{wabaStatusMsg.text}</p>
      )}

      <div className="button-row" style={{ marginTop: 16, alignItems: 'center' }}>
        {office.callingStatus === 'ENABLED' ? (
          <span className="badge success">📞 Calling Enabled</span>
        ) : (
          <span className="badge neutral">Calling Not Enabled</span>
        )}
        <button className="secondary" onClick={handleToggleCalling} disabled={togglingCalling}>
          {togglingCalling ? 'Updating…' : office.callingStatus === 'ENABLED' ? 'Disable Calling' : 'Enable Calling'}
        </button>
      </div>
      {callingStatusMsg && (
        <p className={`status-line ${callingStatusMsg.ok ? 'success' : 'error'}`}>{callingStatusMsg.text}</p>
      )}
    </div>
  );
}
