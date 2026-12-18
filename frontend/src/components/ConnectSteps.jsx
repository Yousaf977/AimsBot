import { useState } from 'react';
import { apiFetch } from '../api.js';

const MARK = { ok: '✓', warn: '!', fail: '✕' };

// What Meta said at each step of connecting a number (see backend
// services/whatsappConnect.js), so a failure shows exactly where and why.
export function ConnectSteps({ result }) {
  if (!result) return null;
  const warned = result.steps?.some((s) => s.status === 'warn');
  return (
    <div className="connect-result" role="status">
      <strong>
        {result.ok
          ? warned
            ? 'Saved, but check the marked points'
            : 'Connected. Send a WhatsApp message to this number to try it.'
          : 'Not connected. Nothing was changed.'}
      </strong>
      <ul>
        {(result.steps || []).map((s) => (
          <li key={s.label} className={s.status}>
            <i aria-hidden="true">{MARK[s.status]}</i>
            <span><b>{s.label}:</b> {s.detail}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

// Shared by every "connect a number" form: main number, extra number, new number.
export function useConnectNumber(city) {
  const [connecting, setConnecting] = useState(false);
  const [result, setResult] = useState(null);

  async function connect(details) {
    setConnecting(true);
    setResult(null);
    try {
      const res = await apiFetch(`/admin/offices/${encodeURIComponent(city)}/connect-number`, {
        method: 'POST',
        body: JSON.stringify({ ...details, siteUrl: window.location.origin }),
      });
      setResult(res);
      return res;
    } catch (err) {
      const failed = { ok: false, steps: [{ label: 'Stopped', status: 'fail', detail: err.message }] };
      setResult(failed);
      return failed;
    } finally {
      setConnecting(false);
    }
  }

  return { connecting, result, connect };
}

export function PinField({ value, onChange }) {
  return (
    <>
      <label>6-digit PIN <span className="muted">(only if the number isn't registered yet)</span></label>
      <input
        type="text"
        inputMode="numeric"
        maxLength={6}
        autoComplete="off"
        value={value}
        onChange={(e) => onChange(e.target.value.replace(/\D/g, ''))}
        placeholder="New number: choose any 6 digits and write them down"
      />
    </>
  );
}
