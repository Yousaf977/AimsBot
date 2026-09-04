import { Fragment, useEffect, useState } from 'react';
import { apiFetch } from '../api.js';
import { formatDateTime as formatDate } from '../timeFormat.js';
import { GRANTABLE_SECTIONS, HR_GRANTABLE_SECTIONS } from '../App.jsx';

const OFFICES = ['Faisalabad', 'Lahore', 'Islamabad'];
const MIN_PASSWORD_LENGTH = 4;

// Shared inline "change password" row for both HR and Admin login tables -
// only root admin ever reaches either table's Change Password button (see
// requireAdmin on both PUT .../password routes), so no extra permission
// plumbing is needed here beyond just calling the given endpoint.
function ChangePasswordForm({ colSpan, onSave, onCancel, saving }) {
  const [value, setValue] = useState('');
  const [error, setError] = useState(null);

  async function handleSave() {
    setError(null);
    try {
      await onSave(value);
    } catch (err) {
      setError(err.message);
    }
  }

  return (
    <tr>
      <td colSpan={colSpan}>
        <div className="card" style={{ margin: 0 }}>
          <label>New password</label>
          <input
            type="password"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder="Set a new password"
            autoFocus
          />
          {value.length > 0 && value.length < MIN_PASSWORD_LENGTH && (
            <p className="status-line error" style={{ marginTop: 4 }}>
              Password must be at least {MIN_PASSWORD_LENGTH} characters (letters, numbers, or symbols all count).
            </p>
          )}
          <div className="button-row">
            <button onClick={handleSave} disabled={saving || value.length < MIN_PASSWORD_LENGTH}>
              {saving ? 'Saving…' : 'Save Password'}
            </button>
            <button className="secondary" onClick={onCancel}>Cancel</button>
          </div>
          {error && <p className="status-line error">{error}</p>}
        </div>
      </td>
    </tr>
  );
}

// --- HR (office-scoped) logins ----------------------------------------------

// An HR account defaults to `unrestricted: true` (permissions: null on the
// server - the historical behavior every HR login has always had: full
// access to Conversations/Social Media Chats/Call Log/Scheduled Interviews/
// Leads). Unchecking it reveals the section checkboxes so specific access
// can be granted or removed for that one account without recreating it.
function emptyHrPermState() {
  const perms = {};
  HR_GRANTABLE_SECTIONS.forEach((s) => { perms[s.key] = false; });
  return { unrestricted: true, perms };
}

function hrPermsToPayload({ unrestricted, perms }) {
  return { permissions: unrestricted ? null : Object.keys(perms).filter((k) => perms[k]) };
}

function hrPermsFromUser({ permissions }) {
  if (permissions === null || permissions === undefined) return emptyHrPermState();
  const perms = {};
  HR_GRANTABLE_SECTIONS.forEach((s) => { perms[s.key] = permissions.includes(s.key); });
  return { unrestricted: false, perms };
}

function HrAccessCheckboxes({ unrestricted, perms, onChange }) {
  return (
    <>
      <label className="checkbox-row">
        <input type="checkbox" checked={unrestricted} onChange={(e) => onChange({ unrestricted: e.target.checked, perms })} />
        Unrestricted (full access to every HR section - the default)
      </label>
      {!unrestricted && (
        <div className="checkbox-grid" style={{ marginTop: 8 }}>
          {HR_GRANTABLE_SECTIONS.map((s) => (
            <label key={s.key} className="checkbox-row">
              <input
                type="checkbox"
                checked={!!perms[s.key]}
                onChange={(e) => onChange({ unrestricted, perms: { ...perms, [s.key]: e.target.checked } })}
              />
              {s.label}
            </label>
          ))}
        </div>
      )}
    </>
  );
}

function accessSummary(permissions) {
  if (permissions === null || permissions === undefined) return 'Full access';
  if (!permissions.length) return 'No access';
  return HR_GRANTABLE_SECTIONS.filter((s) => permissions.includes(s.key)).map((s) => s.label).join(', ');
}

function HrLogins({ officeChoices, canChangePassword }) {
  const [users, setUsers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [office, setOffice] = useState(officeChoices[0] || '');
  const [shareHistory, setShareHistory] = useState(true);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState(null);

  const [pwEditId, setPwEditId] = useState(null);
  const [pwSaving, setPwSaving] = useState(false);

  const [accessEditId, setAccessEditId] = useState(null);
  const [accessForm, setAccessForm] = useState(emptyHrPermState());
  const [accessSaving, setAccessSaving] = useState(false);

  function load() {
    setLoading(true);
    apiFetch('/admin/hr-users')
      .then((data) => setUsers(data.users))
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
  }

  useEffect(load, []);

  async function handleCreate(e) {
    e.preventDefault();
    setCreating(true);
    setCreateError(null);
    try {
      await apiFetch('/admin/hr-users', {
        method: 'POST',
        body: JSON.stringify({ username: username.trim(), password, office, shareHistory }),
      });
      setUsername('');
      setPassword('');
      setShareHistory(true);
      load();
    } catch (err) {
      setCreateError(err.message);
    } finally {
      setCreating(false);
    }
  }

  async function handleDelete(id) {
    await apiFetch(`/admin/hr-users/${id}`, { method: 'DELETE' });
    load();
  }

  async function savePassword(id, newPassword) {
    setPwSaving(true);
    try {
      await apiFetch(`/admin/hr-users/${id}/password`, {
        method: 'PUT',
        body: JSON.stringify({ password: newPassword }),
      });
      setPwEditId(null);
    } finally {
      setPwSaving(false);
    }
  }

  function startAccessEdit(user) {
    setPwEditId(null);
    setAccessEditId(user.id);
    setAccessForm(hrPermsFromUser(user));
  }

  async function saveAccess(id) {
    setAccessSaving(true);
    try {
      await apiFetch(`/admin/hr-users/${id}/permissions`, {
        method: 'PUT',
        body: JSON.stringify(hrPermsToPayload(accessForm)),
      });
      setAccessEditId(null);
      load();
    } finally {
      setAccessSaving(false);
    }
  }

  return (
    <>
      <div className="card">
        <h2 style={{ marginTop: 0 }}>Create HR Login</h2>
        <form onSubmit={handleCreate}>
          <label>Office</label>
          <select value={office} onChange={(e) => setOffice(e.target.value)}>
            {officeChoices.map((o) => (
              <option key={o} value={o}>{o}</option>
            ))}
          </select>

          <label>Username</label>
          <input type="text" value={username} onChange={(e) => setUsername(e.target.value)} placeholder="e.g. islamabad_hr" />

          <label>Password</label>
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Set a password" />
          {password.length > 0 && password.length < MIN_PASSWORD_LENGTH && (
            <p className="status-line error" style={{ marginTop: 4 }}>
              Password must be at least {MIN_PASSWORD_LENGTH} characters (letters, numbers, or symbols all count).
            </p>
          )}

          <label className="checkbox-row" style={{ marginTop: 12 }}>
            <input type="checkbox" checked={shareHistory} onChange={(e) => setShareHistory(e.target.checked)} />
            Share existing history (dashboard stats, chats, leads) - unchecked means this login only ever sees
            what comes in from today onward
          </label>

          <div className="button-row">
            <button type="submit" disabled={creating || !username.trim() || password.length < MIN_PASSWORD_LENGTH}>
              {creating ? 'Creating…' : 'Create Login'}
            </button>
          </div>
          {createError && <p className="status-line error">{createError}</p>}
        </form>
      </div>

      <div className="card">
        <h2 style={{ marginTop: 0 }}>Existing HR Logins</h2>
        {loading && <p className="muted">Loading…</p>}
        {error && <p className="status-line error">{error}</p>}
        {!loading && !error && (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Office</th>
                  <th>Username</th>
                  <th>Access</th>
                  <th>History</th>
                  <th>Created</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {users.length === 0 && (
                  <tr>
                    <td colSpan={6} className="muted">No HR logins created yet.</td>
                  </tr>
                )}
                {users.map((u) => (
                  <Fragment key={u.id}>
                    <tr>
                      <td>{u.office}</td>
                      <td>{u.username}</td>
                      <td>{accessSummary(u.permissions)}</td>
                      <td>{u.history_cutoff ? `From ${formatDate(u.history_cutoff)}` : 'All history'}</td>
                      <td>{formatDate(u.created_at)}</td>
                      <td style={{ display: 'flex', gap: 6, flexWrap: 'wrap', minWidth: 190 }}>
                        {canChangePassword && (
                          <button className="secondary" onClick={() => { setAccessEditId(null); setPwEditId(u.id); }}>Change Password</button>
                        )}
                        {canChangePassword && (
                          <button className="secondary" onClick={() => { setPwEditId(null); startAccessEdit(u); }}>Edit Access</button>
                        )}
                        <button className="secondary" onClick={() => handleDelete(u.id)}>Remove</button>
                      </td>
                    </tr>
                    {canChangePassword && accessEditId === u.id && (
                      <tr>
                        <td colSpan={6}>
                          <div className="card" style={{ margin: 0 }}>
                            <HrAccessCheckboxes {...accessForm} onChange={setAccessForm} />
                            <div className="button-row">
                              <button onClick={() => saveAccess(u.id)} disabled={accessSaving}>
                                {accessSaving ? 'Saving…' : 'Save Access'}
                              </button>
                              <button className="secondary" onClick={() => setAccessEditId(null)}>Cancel</button>
                            </div>
                          </div>
                        </td>
                      </tr>
                    )}
                    {canChangePassword && pwEditId === u.id && (
                      <ChangePasswordForm
                        colSpan={6}
                        saving={pwSaving}
                        onSave={(pw) => savePassword(u.id, pw)}
                        onCancel={() => setPwEditId(null)}
                      />
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}

// --- Custom Admin logins (granular section + office permissions) -----------

function emptyPermState() {
  const perms = {};
  GRANTABLE_SECTIONS.forEach((s) => { perms[s.key] = false; });
  const offices = {};
  OFFICES.forEach((o) => { offices[o] = false; });
  return { perms, offices, canReply: true, canManageHr: false, shareHistory: true };
}

function PermissionCheckboxes({ perms, offices, canReply, canManageHr, shareHistory, onChange }) {
  const common = { perms, offices, canReply, canManageHr, shareHistory };
  return (
    <>
      <label>Sections this account can access</label>
      <div className="checkbox-grid">
        {GRANTABLE_SECTIONS.map((s) => (
          <label key={s.key} className="checkbox-row">
            <input
              type="checkbox"
              checked={!!perms[s.key]}
              onChange={(e) => onChange({ ...common, perms: { ...perms, [s.key]: e.target.checked } })}
            />
            {s.label}
          </label>
        ))}
      </div>

      {perms.conversations && (
        <label className="checkbox-row" style={{ marginTop: 8 }}>
          <input
            type="checkbox"
            checked={canReply === false}
            onChange={(e) => onChange({ ...common, canReply: !e.target.checked })}
          />
          View only - cannot send messages, take over chats, or use calling
        </label>
      )}

      <label style={{ marginTop: 12 }}>Offices this account can access</label>
      <div className="checkbox-grid">
        {OFFICES.map((o) => (
          <label key={o} className="checkbox-row">
            <input
              type="checkbox"
              checked={!!offices[o]}
              onChange={(e) => onChange({ ...common, offices: { ...offices, [o]: e.target.checked } })}
            />
            {o}
          </label>
        ))}
      </div>

      <label className="checkbox-row" style={{ marginTop: 12 }}>
        <input
          type="checkbox"
          checked={!!canManageHr}
          onChange={(e) => onChange({ ...common, canManageHr: e.target.checked })}
        />
        Can create/delete HR logins for its assigned offices above (only accounts it creates itself - never
        yours or another manager's)
      </label>

      <label className="checkbox-row" style={{ marginTop: 12 }}>
        <input
          type="checkbox"
          checked={shareHistory !== false}
          onChange={(e) => onChange({ ...common, shareHistory: e.target.checked })}
        />
        Share existing history (dashboard stats, chats, leads) - unchecked means this login only ever sees
        what comes in from today onward
      </label>
    </>
  );
}

function toArrays({ perms, offices, canReply, canManageHr, shareHistory }) {
  return {
    permissions: Object.keys(perms).filter((k) => perms[k]),
    offices: Object.keys(offices).filter((k) => offices[k]),
    canReply,
    canManageHr: !!canManageHr,
    shareHistory: shareHistory !== false,
  };
}

function fromArrays({ permissions, offices, canReply, canManageHr, historyCutoff }) {
  const state = emptyPermState();
  (permissions || []).forEach((p) => { state.perms[p] = true; });
  (offices || []).forEach((o) => { state.offices[o] = true; });
  state.canReply = canReply !== false;
  state.canManageHr = !!canManageHr;
  state.shareHistory = !historyCutoff;
  return state;
}

function AdminLogins() {
  const [users, setUsers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [form, setForm] = useState(emptyPermState());
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState(null);

  const [editingId, setEditingId] = useState(null);
  const [editForm, setEditForm] = useState(emptyPermState());
  const [savingEdit, setSavingEdit] = useState(false);

  const [pwEditId, setPwEditId] = useState(null);
  const [pwSaving, setPwSaving] = useState(false);

  function load() {
    setLoading(true);
    apiFetch('/admin/admin-users')
      .then((data) => setUsers(data.users))
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
  }

  useEffect(load, []);

  async function handleCreate(e) {
    e.preventDefault();
    setCreating(true);
    setCreateError(null);
    try {
      await apiFetch('/admin/admin-users', {
        method: 'POST',
        body: JSON.stringify({ username: username.trim(), password, ...toArrays(form) }),
      });
      setUsername('');
      setPassword('');
      setForm(emptyPermState());
      load();
    } catch (err) {
      setCreateError(err.message);
    } finally {
      setCreating(false);
    }
  }

  async function handleDelete(id) {
    await apiFetch(`/admin/admin-users/${id}`, { method: 'DELETE' });
    load();
  }

  function startEdit(user) {
    setPwEditId(null);
    setEditingId(user.id);
    setEditForm(fromArrays(user));
  }

  async function saveEdit(id) {
    setSavingEdit(true);
    try {
      await apiFetch(`/admin/admin-users/${id}/permissions`, {
        method: 'PUT',
        body: JSON.stringify(toArrays(editForm)),
      });
      setEditingId(null);
      load();
    } finally {
      setSavingEdit(false);
    }
  }

  function startPwEdit(id) {
    setEditingId(null);
    setPwEditId(id);
  }

  async function savePassword(id, newPassword) {
    setPwSaving(true);
    try {
      await apiFetch(`/admin/admin-users/${id}/password`, {
        method: 'PUT',
        body: JSON.stringify({ password: newPassword }),
      });
      setPwEditId(null);
    } finally {
      setPwSaving(false);
    }
  }

  return (
    <>
      <div className="card">
        <h2 style={{ marginTop: 0 }}>Create Admin Login</h2>
        <p className="muted" style={{ marginTop: -8 }}>
          A custom login with exactly the sections and offices you choose below - unlike the root admin account, it only ever
          sees what's checked here. This account can never manage roles/other logins, no matter what's granted.
        </p>
        <form onSubmit={handleCreate}>
          <label>Username</label>
          <input type="text" value={username} onChange={(e) => setUsername(e.target.value)} placeholder="e.g. regional_manager" />

          <label>Password</label>
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Set a password" />
          {password.length > 0 && password.length < MIN_PASSWORD_LENGTH && (
            <p className="status-line error" style={{ marginTop: 4 }}>
              Password must be at least {MIN_PASSWORD_LENGTH} characters (letters, numbers, or symbols all count).
            </p>
          )}

          <PermissionCheckboxes {...form} onChange={setForm} />

          <div className="button-row">
            <button type="submit" disabled={creating || !username.trim() || password.length < MIN_PASSWORD_LENGTH}>
              {creating ? 'Creating…' : 'Create Login'}
            </button>
          </div>
          {createError && <p className="status-line error">{createError}</p>}
        </form>
      </div>

      <div className="card">
        <h2 style={{ marginTop: 0 }}>Existing Admin Logins</h2>
        {loading && <p className="muted">Loading…</p>}
        {error && <p className="status-line error">{error}</p>}
        {!loading && !error && (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Username</th>
                  <th>Sections</th>
                  <th>Offices</th>
                  <th>Reply?</th>
                  <th>Manage HR?</th>
                  <th>History</th>
                  <th>Created</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {users.length === 0 && (
                  <tr>
                    <td colSpan={8} className="muted">No admin logins created yet.</td>
                  </tr>
                )}
                {users.map((u) => (
                  <Fragment key={u.id}>
                    <tr>
                      <td>{u.username}</td>
                      <td>{u.permissions.length ? u.permissions.join(', ') : <span className="muted">none</span>}</td>
                      <td>{u.offices.length ? u.offices.join(', ') : <span className="muted">none</span>}</td>
                      <td>{u.canReply ? 'Yes' : 'View only'}</td>
                      <td>{u.canManageHr ? 'Yes' : 'No'}</td>
                      <td>{u.historyCutoff ? `From ${formatDate(u.historyCutoff)}` : 'All history'}</td>
                      <td>{formatDate(u.createdAt)}</td>
                      <td style={{ display: 'flex', gap: 6, flexWrap: 'wrap', minWidth: 190 }}>
                        <button className="secondary" onClick={() => startEdit(u)}>Edit</button>
                        <button className="secondary" onClick={() => startPwEdit(u.id)}>Change Password</button>
                        <button className="secondary" onClick={() => handleDelete(u.id)}>Remove</button>
                      </td>
                    </tr>
                    {editingId === u.id && (
                      <tr>
                        <td colSpan={8}>
                          <div className="card" style={{ margin: 0 }}>
                            <PermissionCheckboxes {...editForm} onChange={setEditForm} />
                            <div className="button-row">
                              <button onClick={() => saveEdit(u.id)} disabled={savingEdit}>
                                {savingEdit ? 'Saving…' : 'Save Permissions'}
                              </button>
                              <button className="secondary" onClick={() => setEditingId(null)}>Cancel</button>
                            </div>
                          </div>
                        </td>
                      </tr>
                    )}
                    {pwEditId === u.id && (
                      <ChangePasswordForm
                        colSpan={8}
                        saving={pwSaving}
                        onSave={(pw) => savePassword(u.id, pw)}
                        onCancel={() => setPwEditId(null)}
                      />
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}

export default function RolesManager({ session }) {
  const isRootAdmin = session?.role === 'admin';

  if (isRootAdmin) {
    return (
      <>
        <HrLogins officeChoices={OFFICES} canChangePassword />
        <AdminLogins />
      </>
    );
  }

  // A restricted_admin only ever reaches this component at all when it has
  // canManageHr (see App.jsx's nav/route gating) - it gets HR management
  // scoped to its own permitted offices, and never sees Admin Logins at all
  // (creating/editing admin_users accounts stays 100% root-only, always).
  // Resetting an HR account's password specifically stays root-admin-only,
  // no delegation (see routes/admin.js PUT /hr-users/:id/password -
  // requireAdmin, unlike delete which uses requireHrManageAccess) - so this
  // button must not be offered here, it would just 403.
  return <HrLogins officeChoices={session?.offices || []} canChangePassword={false} />;
}
