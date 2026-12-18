import { useState } from 'react';
import { apiFetch } from '../api.js';
import { ConnectSteps, PinField, useConnectNumber } from './ConnectSteps.jsx';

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
  const [pin, setPin] = useState('');
  const { connecting, result, connect } = useConnectNumber(selectedCity);
  const [removing, setRemoving] = useState(null);
  const [statusMsg, setStatusMsg] = useState(null);

  async function handleAdd() {
    setStatusMsg(null);
    const res = await connect({ target: 'secondary', phoneNumberId, accessToken, label, wabaId, pin });
    if (res.ok) {
      setPhoneNumberId('');
      setAccessToken('');
      setLabel('');
      setWabaId('');
      setPin('');
      onChanged();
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
        Adds an extra WhatsApp number to an office. Copy the three details from Meta (WhatsApp &gt; API Setup) and
        this checks them, registers the number and turns its messages on. Replies always go back out from the same
        number the candidate messaged. To replace an office's main number, use its card under Offices.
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

      <label style={{ marginTop: 12 }}>WhatsApp Business Account ID</label>
      <input
        type="text"
        value={wabaId}
        onChange={(e) => setWabaId(e.target.value)}
        placeholder="e.g. 1546713093368482"
      />

      <PinField value={pin} onChange={setPin} />

      <div className="button-row">
        <button onClick={handleAdd} disabled={connecting || !selectedCity || !phoneNumberId || !accessToken || !wabaId}>
          {connecting ? 'Connecting with Meta…' : 'Connect Number'}
        </button>
      </div>
      <ConnectSteps result={result} />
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
