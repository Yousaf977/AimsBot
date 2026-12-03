import { useState } from 'react';
import { apiFetch } from '../api.js';
import SecondaryNumberRow from './SecondaryNumberRow.jsx';

// canManageNumbers: adding/editing/removing secondary numbers is root-admin
// only server-side (requireAdmin), so restricted admins don't see those controls.
export default function OfficeCard({ office, onChanged, canManageNumbers = false }) {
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
  const [newPhoneNumberId, setNewPhoneNumberId] = useState('');
  const [newAccessToken, setNewAccessToken] = useState('');
  const [newLabel, setNewLabel] = useState('');
  const [newWabaId, setNewWabaId] = useState('');
  const [addingSecondary, setAddingSecondary] = useState(false);
  const [addSecondaryMsg, setAddSecondaryMsg] = useState(null);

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

  async function handleAddSecondary() {
    setAddingSecondary(true);
    setAddSecondaryMsg(null);
    try {
      await apiFetch(`/admin/offices/${office.city}/secondary-numbers`, {
        method: 'POST',
        body: JSON.stringify({
          phoneNumberId: newPhoneNumberId,
          accessToken: newAccessToken,
          label: newLabel,
          wabaId: newWabaId,
        }),
      });
      setNewPhoneNumberId('');
      setNewAccessToken('');
      setNewLabel('');
      setNewWabaId('');
      setAddSecondaryMsg({ ok: true, text: `Connected - this number now also routes to ${office.city}.` });
      onChanged();
    } catch (err) {
      setAddSecondaryMsg({ ok: false, text: err.message });
    } finally {
      setAddingSecondary(false);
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

      <label style={{ marginTop: 16 }}>
        Secondary WhatsApp Numbers
        <span className="muted"> - extra numbers that also route to {office.city}; replies always go back out via the same number the candidate messaged</span>
      </label>

      {(office.secondaryNumbers || []).map((n) => (
        <SecondaryNumberRow key={n.phoneNumberId} city={office.city} number={n} onChanged={onChanged} canManage={canManageNumbers} />
      ))}

      {canManageNumbers && (
      <div className="card" style={{ background: 'var(--card-bg-alt, #f7f8fa)', marginTop: 10 }}>
        <strong>+ Connect a New Number</strong>
        <label style={{ marginTop: 8 }}>Phone Number ID</label>
        <input type="text" value={newPhoneNumberId} onChange={(e) => setNewPhoneNumberId(e.target.value)} placeholder="e.g. 1241258305745241" />

        <label>Access Token</label>
        <input
          type="password"
          value={newAccessToken}
          onChange={(e) => setNewAccessToken(e.target.value)}
          placeholder="Paste access token (often the same one as above, if issued for the same Meta app/Business)"
        />

        <label>Label (optional)</label>
        <input type="text" value={newLabel} onChange={(e) => setNewLabel(e.target.value)} placeholder="e.g. business name shown in WhatsApp Manager" />

        <label>WhatsApp Business Account ID (optional)</label>
        <input type="text" value={newWabaId} onChange={(e) => setNewWabaId(e.target.value)} placeholder="Needed to Subscribe App to WABA below" />

        <div className="button-row">
          <button onClick={handleAddSecondary} disabled={addingSecondary || !newPhoneNumberId || !newAccessToken}>
            {addingSecondary ? 'Connecting…' : 'Connect Number'}
          </button>
        </div>
        {addSecondaryMsg && (
          <p className={`status-line ${addSecondaryMsg.ok ? 'success' : 'error'}`}>{addSecondaryMsg.text}</p>
        )}
      </div>
      )}
    </div>
  );
}
