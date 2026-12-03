import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiFetch } from '../api.js';

const ANY = '*';

// Same most-specific-wins rule as backend services/messageTemplates.js:
// office+position > office > position > all > built-in default.
function effectiveFor(overrides, key, city, role) {
  const candidates = overrides.filter(
    (o) => o.key === key && (o.city === city || o.city === ANY) && (o.role === role || o.role === ANY)
  );
  const rank = (o) => (o.city !== ANY ? 0 : 2) + (o.role !== ANY ? 0 : 1);
  candidates.sort((a, b) => rank(a) - rank(b));
  return candidates[0] || null;
}

function scopeLabel(city, role) {
  const c = city === ANY ? 'All offices' : city;
  const r = role === ANY ? 'all positions' : role;
  return `${c} · ${r}`;
}

function formatWhen(ms) {
  if (!ms) return '';
  return new Date(ms).toLocaleString();
}

// Admin Settings -> Message Templates. Each bot message can be customised
// for all offices, one office, one position, or one office + one position -
// e.g. a different interview invite for Islamabad's IT Support hiring - with
// {{placeholders}} filled from Company Info at send time.
export default function MessageTemplates() {
  const [defs, setDefs] = useState([]);
  const [overrides, setOverrides] = useState([]);
  const [cities, setCities] = useState([]);
  const [roles, setRoles] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);

  const [activeKey, setActiveKey] = useState('interview_invite');
  const [city, setCity] = useState(ANY);
  const [role, setRole] = useState(ANY);
  const [text, setText] = useState('');
  const [dirty, setDirty] = useState(false);
  const [baseStamp, setBaseStamp] = useState(null); // updatedAt of the exact-scope version we started from
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState(null);
  const [preview, setPreview] = useState('');
  const [previewMeta, setPreviewMeta] = useState(null);
  const textareaRef = useRef(null);
  const previewSeq = useRef(0);

  const def = useMemo(() => defs.find((d) => d.key === activeKey), [defs, activeKey]);
  const exact = useMemo(
    () => overrides.find((o) => o.key === activeKey && o.city === city && o.role === role) || null,
    [overrides, activeKey, city, role]
  );
  const effective = useMemo(() => effectiveFor(overrides, activeKey, city, role), [overrides, activeKey, city, role]);

  const load = useCallback(() => {
    setLoadError(null);
    return apiFetch('/admin/message-templates')
      .then((data) => {
        setDefs(data.templates || []);
        setOverrides(data.overrides || []);
        setCities(data.cities || []);
        setRoles(data.roles || []);
        return data;
      })
      .catch((err) => setLoadError(err.message))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // Main Menu / Connect with HR are per office only, never per position.
  useEffect(() => {
    if (def && def.roleScoped === false && role !== ANY) setRole(ANY);
  }, [def, role]);

  // Whenever the template type or scope changes (and there are no unsaved
  // edits), show the text that applies to that scope right now.
  useEffect(() => {
    if (!def || dirty) return;
    setText(exact ? exact.body : effective ? effective.body : def.default);
    setBaseStamp(exact ? exact.updatedAt : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [def, exact, effective]);

  // Live preview, debounced; stale responses are ignored.
  useEffect(() => {
    if (!def) return undefined;
    const seq = ++previewSeq.current;
    const t = setTimeout(() => {
      apiFetch('/admin/message-templates/preview', {
        method: 'POST',
        body: JSON.stringify({ key: activeKey, city, role, body: text }),
      })
        .then((res) => {
          if (seq !== previewSeq.current) return;
          setPreview(res.text);
          setPreviewMeta({ city: res.city, role: res.role });
        })
        .catch(() => {});
    }, 350);
    return () => clearTimeout(t);
  }, [def, activeKey, city, role, text]);

  function confirmDiscard() {
    return !dirty || window.confirm('You have unsaved changes to this template. Discard them?');
  }

  function switchTo(nextKey, nextCity, nextRole) {
    if (!confirmDiscard()) return;
    setDirty(false);
    setStatusMsg(null);
    setActiveKey(nextKey);
    setCity(nextCity);
    setRole(nextRole);
  }

  function insertPlaceholder(p) {
    const token = `{{${p}}}`;
    const el = textareaRef.current;
    if (!el) {
      setText((t) => t + token);
    } else {
      const start = el.selectionStart ?? text.length;
      const end = el.selectionEnd ?? text.length;
      const next = text.slice(0, start) + token + text.slice(end);
      setText(next);
      requestAnimationFrame(() => {
        el.focus();
        el.selectionStart = el.selectionEnd = start + token.length;
      });
    }
    setDirty(true);
  }

  async function handleSave() {
    setSaving(true);
    setStatusMsg(null);
    try {
      await apiFetch(`/admin/message-templates/${activeKey}`, {
        method: 'PUT',
        body: JSON.stringify({ city, role, body: text, expectedUpdatedAt: baseStamp }),
      });
      setDirty(false);
      await load();
      setStatusMsg({ ok: true, text: `Saved for ${scopeLabel(city, role)}. The bot uses it from the next message.` });
    } catch (err) {
      setStatusMsg({ ok: false, text: err.message, conflict: err.status === 409 });
    } finally {
      setSaving(false);
    }
  }

  async function handleRemove() {
    if (!exact) return;
    if (!window.confirm(`Remove the custom "${def.label}" for ${scopeLabel(city, role)}? It will fall back to the next broader version.`)) return;
    setSaving(true);
    setStatusMsg(null);
    try {
      const qs = new URLSearchParams({ city, role }).toString();
      await apiFetch(`/admin/message-templates/${activeKey}?${qs}`, { method: 'DELETE' });
      setDirty(false);
      await load();
      setStatusMsg({ ok: true, text: 'Custom version removed.' });
    } catch (err) {
      setStatusMsg({ ok: false, text: err.message });
    } finally {
      setSaving(false);
    }
  }

  async function reloadAfterConflict() {
    setDirty(false);
    setStatusMsg(null);
    await load();
  }

  if (loading) return <div className="card">Loading…</div>;
  if (loadError) {
    return (
      <div className="card">
        <p className="status-line error">{loadError}</p>
        <button onClick={load}>Retry</button>
      </div>
    );
  }
  if (!def) return <div className="card">No templates available.</div>;

  const usingNow = exact
    ? `a custom version for exactly ${scopeLabel(city, role)}`
    : effective
      ? `the custom version for ${scopeLabel(effective.city, effective.role)} (broader scope)`
      : 'the built-in default';
  const customList = overrides.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  return (
    <div className="card">
      <h2 style={{ margin: 0 }}>Message Templates</h2>
      <p className="muted" style={{ margin: '4px 0 12px' }}>
        Edit what the bot sends to candidates. Set wording for all offices, one office, one position, or one office +
        one position - the most specific one is used. <code>{'{{placeholders}}'}</code> are filled from Company Info
        (address, HR number, salary, timings…) at send time, so keep them spelled exactly.
      </p>

      <div className="button-row" style={{ marginTop: 0, flexWrap: 'wrap' }}>
        {defs.map((d) => (
          <button
            key={d.key}
            className={d.key === activeKey ? '' : 'secondary'}
            onClick={() => d.key !== activeKey && switchTo(d.key, city, role)}
          >
            {d.label}
          </button>
        ))}
      </div>
      <p className="muted" style={{ margin: '8px 0 12px', fontSize: 12.5 }}>{def.description}</p>

      <div className="field-row">
        <div>
          <label>Office</label>
          <select value={city} onChange={(e) => switchTo(activeKey, e.target.value, role)}>
            <option value={ANY}>All offices</option>
            {cities.map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>
        </div>
        {def.roleScoped !== false && (
          <div>
            <label>Position</label>
            <select value={role} onChange={(e) => switchTo(activeKey, city, e.target.value)}>
              <option value={ANY}>All positions</option>
              {roles.map((r) => (
                <option key={r} value={r}>{r}</option>
              ))}
            </select>
          </div>
        )}
      </div>

      <p style={{ margin: '10px 0' }}>
        <span className={`badge ${exact ? 'success' : 'neutral'}`}>
          {exact ? 'Custom for this scope' : 'Inherited'}
        </span>{' '}
        <span className="muted" style={{ fontSize: 12.5 }}>
          {scopeLabel(city, role)} currently uses {usingNow}.
          {exact?.updatedBy ? ` Last edited by ${exact.updatedBy} on ${formatWhen(exact.updatedAt)}.` : ''}
        </span>
      </p>

      <label>Placeholders (click to insert at the cursor)</label>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, margin: '4px 0 10px' }}>
        {def.placeholders.map((p) => (
          <button
            key={p.key}
            type="button"
            className="secondary"
            title={p.desc}
            style={{ fontFamily: 'monospace', fontSize: 12, padding: '3px 8px' }}
            onClick={() => insertPlaceholder(p.key)}
          >
            {`{{${p.key}}}`}
          </button>
        ))}
      </div>

      <div className="grid-cards" style={{ alignItems: 'start' }}>
        <div>
          <label>Template text</label>
          <textarea
            ref={textareaRef}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setDirty(true);
            }}
            rows={20}
            style={{ width: '100%', fontFamily: 'monospace', fontSize: 13 }}
          />
          <p className="muted" style={{ fontSize: 11.5, margin: '4px 0 0' }}>{text.length} / 4000 characters</p>
        </div>
        <div>
          <label>
            Live preview{previewMeta ? ` (sample candidate · ${previewMeta.city} · ${previewMeta.role})` : ''}
          </label>
          <div
            style={{
              whiteSpace: 'pre-wrap',
              background: 'var(--card-bg-alt, #f4f6f8)',
              border: '1px solid var(--border)',
              borderRadius: 8,
              padding: 12,
              fontSize: 13,
              minHeight: 200,
            }}
          >
            {preview}
          </div>
        </div>
      </div>

      <div className="button-row">
        <button onClick={handleSave} disabled={saving || !text.trim() || (!dirty && !!exact)}>
          {saving ? 'Saving…' : `Save for ${scopeLabel(city, role)}`}
        </button>
        {exact && (
          <button className="secondary" onClick={handleRemove} disabled={saving}>
            Remove custom version
          </button>
        )}
        {dirty && (
          <button
            className="secondary"
            onClick={() => {
              setDirty(false);
              setText(exact ? exact.body : effective ? effective.body : def.default);
            }}
            disabled={saving}
          >
            Discard changes
          </button>
        )}
        <button
          className="secondary"
          onClick={() => {
            setText(def.default);
            setDirty(true);
          }}
          disabled={saving}
        >
          Load built-in default
        </button>
      </div>
      {statusMsg && (
        <p className={`status-line ${statusMsg.ok ? 'success' : 'error'}`}>
          {statusMsg.text}{' '}
          {statusMsg.conflict && (
            <button className="secondary" onClick={reloadAfterConflict}>Load latest version</button>
          )}
        </p>
      )}

      <h3 style={{ marginTop: 24 }}>All custom versions</h3>
      {customList.length === 0 ? (
        <p className="muted">None yet - every message uses the built-in default wording.</p>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table>
            <thead>
              <tr>
                <th>Message</th>
                <th>Office</th>
                <th>Position</th>
                <th>Last edited</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {customList.map((o) => (
                <tr key={`${o.key}|${o.city}|${o.role}`}>
                  <td>{defs.find((d) => d.key === o.key)?.label || o.key}</td>
                  <td>{o.city === ANY ? 'All offices' : o.city}</td>
                  <td>
                    {o.role === ANY ? 'All positions' : o.role}
                    {o.role !== ANY && !roles.includes(o.role) && <span className="badge error" style={{ marginLeft: 6 }}>position removed</span>}
                  </td>
                  <td>{[o.updatedBy, formatWhen(o.updatedAt)].filter(Boolean).join(' · ')}</td>
                  <td>
                    <button className="secondary" onClick={() => switchTo(o.key, o.city, o.role)}>Edit</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
