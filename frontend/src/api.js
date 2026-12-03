const CREDENTIALS_KEY = 'aimsbot_admin_credentials';
const SESSION_KEY = 'aimsbot_admin_session'; // { role: 'admin'|'office', office: string|null, username }

function getCredentials() {
  const raw = sessionStorage.getItem(CREDENTIALS_KEY);
  return raw ? JSON.parse(raw) : null;
}

function setCredentials(username, password) {
  sessionStorage.setItem(CREDENTIALS_KEY, JSON.stringify({ username, password }));
}

function clearCredentials() {
  sessionStorage.removeItem(CREDENTIALS_KEY);
  sessionStorage.removeItem(SESSION_KEY);
}

// App.jsx listens for this and returns to the Login screen.
const UNAUTHORIZED_EVENT = 'aimsbot:unauthorized';

function handleUnauthorized() {
  const hadCredentials = !!getCredentials();
  clearCredentials();
  if (hadCredentials && typeof window !== 'undefined') window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
}

function getSession() {
  const raw = sessionStorage.getItem(SESSION_KEY);
  return raw ? JSON.parse(raw) : null;
}

function authHeader() {
  const creds = getCredentials();
  if (!creds) return {};
  const encoded = btoa(`${creds.username}:${creds.password}`);
  return { Authorization: `Basic ${encoded}` };
}

async function apiFetch(path, options = {}) {
  // FormData (file uploads) must NOT get a manual Content-Type - the browser
  // sets its own with the multipart boundary, which we'd otherwise clobber.
  const isFormData = typeof FormData !== 'undefined' && options.body instanceof FormData;
  const res = await fetch(`/api${path}`, {
    ...options,
    headers: {
      ...(isFormData ? {} : { 'Content-Type': 'application/json' }),
      ...authHeader(),
      ...(options.headers || {}),
    },
  });

  if (res.status === 401) {
    handleUnauthorized();
    const err = new Error('Authentication required.');
    err.status = 401;
    throw err;
  }

  const contentType = res.headers.get('content-type') || '';
  const body = contentType.includes('application/json') ? await res.json() : await res.text();

  if (!res.ok) {
    const message = (body && body.error) || `Request failed (HTTP ${res.status})`;
    const err = new Error(message);
    err.status = res.status;
    throw err;
  }

  return body;
}

// For binary downloads (e.g. the Tardy Points Excel export) - apiFetch
// always parses the response as JSON/text, which would corrupt a binary
// file, so this is a separate path. A plain <a href> can't carry the Basic
// Auth header at all, which is why this exists instead of just linking
// straight to the export URL.
async function apiDownload(path) {
  const res = await fetch(`/api${path}`, { headers: authHeader() });
  if (res.status === 401) {
    handleUnauthorized();
    const err = new Error('Authentication required.');
    err.status = 401;
    throw err;
  }
  if (!res.ok) {
    let message = `Request failed (HTTP ${res.status})`;
    try {
      const body = await res.json();
      if (body?.error) message = body.error;
    } catch {
      /* response wasn't JSON - keep the generic message */
    }
    const err = new Error(message);
    err.status = res.status;
    throw err;
  }
  const disposition = res.headers.get('content-disposition') || '';
  const match = disposition.match(/filename="([^"]+)"/);
  const filename = match ? match[1] : 'download';
  const blob = await res.blob();
  return { blob, filename };
}

// Same as apiDownload, but for an export that needs a POST body (e.g. the
// Interview Evaluation tab's "download selected candidates as a .zip" -
// the list of selected ids has to go somewhere, and a GET query string is
// the wrong place for a potentially long, structured list like that).
async function apiDownloadPost(path, body) {
  const res = await fetch(`/api${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeader() },
    body: JSON.stringify(body),
  });
  if (res.status === 401) {
    handleUnauthorized();
    const err = new Error('Authentication required.');
    err.status = 401;
    throw err;
  }
  if (!res.ok) {
    let message = `Request failed (HTTP ${res.status})`;
    try {
      const errBody = await res.json();
      if (errBody?.error) message = errBody.error;
    } catch {
      /* response wasn't JSON - keep the generic message */
    }
    const err = new Error(message);
    err.status = res.status;
    throw err;
  }
  const disposition = res.headers.get('content-disposition') || '';
  const match = disposition.match(/filename="([^"]+)"/);
  const filename = match ? match[1] : 'download';
  const blob = await res.blob();
  return { blob, filename };
}

// Triggers an actual browser "Save As" for a blob - no server round trip
// beyond the apiDownload() call that already happened.
function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

// Works for BOTH the admin account and any office (HR) account - /me is the
// one endpoint guaranteed to succeed for either, and tells us which one just
// logged in so the rest of the dashboard knows what to show.
async function tryLogin(username, password) {
  setCredentials(username, password);
  try {
    const me = await apiFetch('/admin/me');
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(me));
    return me;
  } catch (err) {
    clearCredentials();
    throw err;
  }
}

export { apiFetch, apiDownload, apiDownloadPost, saveBlob, tryLogin, getCredentials, clearCredentials, getSession, UNAUTHORIZED_EVENT };
