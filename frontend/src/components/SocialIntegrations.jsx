import { useEffect, useState } from 'react';
import { apiFetch } from '../api.js';

function ChannelCard({ title, idLabel, idPlaceholder, idField, tokenField, data, onSave, onTest, botEnabled, onToggleBot }) {
  const [idValue, setIdValue] = useState(data[idField] || '');
  const [tokenValue, setTokenValue] = useState('');
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [togglingBot, setTogglingBot] = useState(false);
  const [statusMsg, setStatusMsg] = useState(null);
  const [botStatusMsg, setBotStatusMsg] = useState(null);

  async function handleToggleBot() {
    setTogglingBot(true);
    setBotStatusMsg(null);
    try {
      const nextEnabled = !botEnabled;
      await onToggleBot(nextEnabled);
      setBotStatusMsg({ ok: true, text: `Bot ${nextEnabled ? 'enabled' : 'disabled'}.` });
    } catch (err) {
      setBotStatusMsg({ ok: false, text: err.message });
    } finally {
      setTogglingBot(false);
    }
  }

  async function handleSave() {
    setSaving(true);
    setStatusMsg(null);
    try {
      await onSave({ [idField]: idValue, [tokenField]: tokenValue || undefined });
      setTokenValue('');
      setStatusMsg({ ok: true, text: 'Saved.' });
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
      const result = await onTest();
      if (result.ok) {
        setStatusMsg({ ok: true, text: `Verified as "${result.name}".` });
      } else {
        setStatusMsg({ ok: false, text: result.error });
      }
    } catch (err) {
      setStatusMsg({ ok: false, text: err.message });
    } finally {
      setTesting(false);
    }
  }

  return (
    <div className="card">
      <div className="button-row" style={{ marginTop: 0, justifyContent: 'space-between' }}>
        <h3 style={{ margin: 0 }}>{title}</h3>
        {botEnabled ? <span className="badge success">🟢 Bot On</span> : <span className="badge neutral">⚪ Bot Off</span>}
      </div>

      <div className="button-row" style={{ marginTop: 8 }}>
        <button className="secondary" onClick={handleToggleBot} disabled={togglingBot}>
          {togglingBot ? 'Updating…' : botEnabled ? 'Turn Bot Off' : 'Turn Bot On'}
        </button>
      </div>
      {botStatusMsg && <p className={`status-line ${botStatusMsg.ok ? 'success' : 'error'}`}>{botStatusMsg.text}</p>}

      <label>{idLabel}</label>
      <input type="text" value={idValue} onChange={(e) => setIdValue(e.target.value)} placeholder={idPlaceholder} />

      <label>Access Token {data.hasAccessToken && <span className="muted">(current: {data.accessToken})</span>}</label>
      <input
        type="password"
        value={tokenValue}
        onChange={(e) => setTokenValue(e.target.value)}
        placeholder={data.hasAccessToken ? 'Leave blank to keep existing token' : 'Paste Page Access Token'}
      />

      <div className="button-row">
        <button onClick={handleSave} disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
        <button className="secondary" onClick={handleTest} disabled={testing}>
          {testing ? 'Testing…' : 'Test Connection'}
        </button>
      </div>
      {statusMsg && <p className={`status-line ${statusMsg.ok ? 'success' : 'error'}`}>{statusMsg.text}</p>}
    </div>
  );
}

// Master switch for the bot auto-replying to Facebook/Instagram POST
// COMMENTS (as opposed to DMs) - see backend/src/services/commentHandling.js.
// Default OFF, and deliberately a separate, more cautious card than the
// channel connection cards above: this had a real incident (the bot replying
// to its own comments in an escalating public loop) before the safety nets
// documented here existed, so the toggle carries that context rather than
// looking like an ordinary settings checkbox.
function CommentAutoReplyCard({ enabled, onSave }) {
  const [checked, setChecked] = useState(enabled);
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState(null);

  useEffect(() => setChecked(enabled), [enabled]);

  async function handleSave() {
    setSaving(true);
    setStatusMsg(null);
    try {
      await onSave({ commentsAutoReplyEnabled: checked });
      setStatusMsg({ ok: true, text: 'Saved.' });
    } catch (err) {
      setStatusMsg({ ok: false, text: err.message });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="card">
      <h3>Comment Auto-Replies</h3>
      <p className="muted" style={{ marginTop: -8 }}>
        When ON, the bot answers genuine questions left as public comments on your Facebook/Instagram posts - a plain
        FAQ gets answered right there in the comments, and anything needing privacy (applying, HR requests, or a
        question outside the public facts) gets a private reply that opens a real DM instead. Plain compliments/
        reactions are always ignored. Protected by a circuit breaker that automatically turns this back off if it
        ever detects more than 5 automated replies within 2 minutes.
      </p>
      <label className="checkbox-row" style={{ marginTop: 4 }}>
        <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
        Enable comment auto-replies
      </label>
      <div className="button-row">
        <button onClick={handleSave} disabled={saving || checked === enabled}>{saving ? 'Saving…' : 'Save'}</button>
      </div>
      {statusMsg && <p className={`status-line ${statusMsg.ok ? 'success' : 'error'}`}>{statusMsg.text}</p>}
    </div>
  );
}

export default function SocialIntegrations() {
  const [social, setSocial] = useState(null);

  function load() {
    apiFetch('/admin/social').then(setSocial);
  }

  useEffect(load, []);

  if (!social) return <div className="card">Loading…</div>;

  return (
    <div className="grid-cards">
      <ChannelCard
        title="Facebook Messenger"
        idLabel="Facebook Page ID"
        idPlaceholder="e.g. 1546713093368482"
        idField="messengerPageId"
        tokenField="messengerAccessToken"
        data={social.messenger}
        onSave={(body) => apiFetch('/admin/social', { method: 'PUT', body: JSON.stringify(body) }).then(load)}
        onTest={() => apiFetch('/admin/social/messenger/test', { method: 'POST' })}
        botEnabled={!!social.messengerBotEnabled}
        onToggleBot={(enabled) =>
          apiFetch('/admin/social', { method: 'PUT', body: JSON.stringify({ messengerBotEnabled: enabled }) }).then(load)
        }
      />
      <ChannelCard
        title="Instagram DMs"
        idLabel="Instagram Business Account ID"
        idPlaceholder="e.g. 178414..."
        idField="instagramBusinessAccountId"
        tokenField="instagramAccessToken"
        data={social.instagram}
        onSave={(body) => apiFetch('/admin/social', { method: 'PUT', body: JSON.stringify(body) }).then(load)}
        onTest={() => apiFetch('/admin/social/instagram/test', { method: 'POST' })}
        botEnabled={!!social.instagramBotEnabled}
        onToggleBot={(enabled) =>
          apiFetch('/admin/social', { method: 'PUT', body: JSON.stringify({ instagramBotEnabled: enabled }) }).then(load)
        }
      />
      <CommentAutoReplyCard
        enabled={!!social.commentsAutoReplyEnabled}
        onSave={(body) => apiFetch('/admin/social', { method: 'PUT', body: JSON.stringify(body) }).then(load)}
      />
    </div>
  );
}
