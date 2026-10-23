import { useState } from 'react';
import { apiFetch } from '../api.js';

// Lets an admin connect any FUTURE WhatsApp number (its Phone Number ID +
// access token from the Meta Developer account) to an existing office,
// entirely from this screen - no code change needed. The number starts
// routing inbound messages to that office immediately, and every reply (bot
// AND an HR agent's manual reply) goes back out via that same number, so the
// candidate's chat stays a single thread. See office_secondary_numbers in
// backend/src/db/index.js and whatsapp.js's override plumbing.
export default function WhatsAppNumbersManager({ offices, onChanged }) {
  const [selectedCity, setSelectedCity] = useState(offices[0]?.city || '');
  const [phoneNumberId, setPhoneNumberId] = useState('');
  const [accessToken, setAccessToken] = useState('');
  const [label, setLabel] = useState('');
  const [wabaId, setWabaId] = useState('');
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState(null);
  const [statusMsg, setStatusMsg] = useState(null);

  async function handleAdd() {
    setAdding(true);
    setStatusMsg(null);
    try {
      await apiFetch(`/admin/offices/${selectedCity}/secondary-numbers`, {
        method: 'POST',
        body: JSON.stringify({ phoneNumberId, accessToken, label, wabaId }),
      });
      setPhoneNumberId('');
      setAccessToken('');
      setLabel('');
      setWabaId('');
      setStatusMsg({ ok: true, text: `Connected - this number now also routes to ${selectedCity}.` });
      onChanged();
    } catch (err) {
      setStatusMsg({ ok: false, text: err.message });
    } finally {
      setAdding(false);
    }
  }

  async function handleRemove(city, phoneNumberIdToRemove) {
    setRemoving(phoneNumberIdToRemove);
    setStatusMsg(null);
    try {
      await apiFetch(`/admin/offices/${city}/secondary-numbers/${phoneNumberIdToRemove}`, { method: 'DELETE' });
      setStatusMsg({ ok: true, text: 'Removed.' });
      onChanged();
    } catch (err) {
      setStatusMsg({ ok: false, text: err.message });
    } finally {
      setRemoving(null);
    }
  }

  return (
    <div className="card">
      <h3 style={{ marginTop: 0 }}>Connect a New Number</h3>
      <p className="muted" style={{ marginTop: 4 }}>
        Add any additional WhatsApp number registered in the Meta Developer account by pasting its Phone Number ID
        and access token here, and pick which existing office it should route to. No code changes needed - it works
        immediately, for as many numbers as you add. Replies (bot and HR) always go back out via the same number the
        candidate messaged.
      </p>

      <label>Office</label>
      <select value={selectedCity} onChange={(e) => setSelectedCity(e.target.value)}>
        {offices.map((o) => (
          <option key={o.city} value={o.city}>{o.city}</option>
        ))}
      </select>

      <label style={{ marginTop: 12 }}>Phone Number ID</label>
      <input
        type="text"
        value={phoneNumberId}
        onChange={(e) => setPhoneNumberId(e.target.value)}
        placeholder="e.g. 1241258305745241"
      />

      <label style={{ marginTop: 12 }}>Access Token</label>
      <input
        type="password"
        value={accessToken}
        onChange={(e) => setAccessToken(e.target.value)}
        placeholder="Paste access token"
      />

      <label style={{ marginTop: 12 }}>Label (optional)</label>
      <input
        type="text"
        value={label}
        onChange={(e) => setLabel(e.target.value)}
        placeholder="e.g. business name shown in WhatsApp Manager"
      />

      <label style={{ marginTop: 12 }}>WhatsApp Business Account ID (optional)</label>
      <input
        type="text"
        value={wabaId}
        onChange={(e) => setWabaId(e.target.value)}
        placeholder="Needed later to Subscribe App to WABA (from the office card)"
      />

      <div className="button-row">
        <button onClick={handleAdd} disabled={adding || !selectedCity || !phoneNumberId || !accessToken}>
          {adding ? 'Connecting…' : 'Connect Number'}
        </button>
      </div>
      {statusMsg && (
        <p className={`status-line ${statusMsg.ok ? 'success' : 'error'}`}>{statusMsg.text}</p>
      )}

      <h3 style={{ marginTop: 24 }}>Connected Secondary Numbers</h3>
      {offices.some((o) => o.secondaryNumbers?.length) ? (
        <ul style={{ margin: '4px 0', paddingLeft: 18 }}>
          {offices.flatMap((o) =>
            (o.secondaryNumbers || []).map((n) => (
              <li key={n.phoneNumberId} style={{ marginBottom: 6 }}>
                <strong>{o.city}</strong> - {n.label ? `${n.label} - ` : ''}{n.phoneNumberId}
                {n.wabaId && <span className="muted"> (WABA: {n.wabaId})</span>}
                <button
                  className="secondary"
                  style={{ marginLeft: 8, padding: '2px 8px' }}
                  onClick={() => handleRemove(o.city, n.phoneNumberId)}
                  disabled={removing === n.phoneNumberId}
                >
                  {removing === n.phoneNumberId ? 'Removing…' : 'Remove'}
                </button>
              </li>
            ))
          )}
        </ul>
      ) : (
        <p className="muted">No secondary numbers connected yet.</p>
      )}
    </div>
  );
}
