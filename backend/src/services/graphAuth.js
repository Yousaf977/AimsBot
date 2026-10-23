// graphAuth.js - Acquires and caches an app-only (client credentials) access
// token for Microsoft Graph, used by services/teamsSync.js to read Teams
// channel messages. Deliberately NOT a per-user/delegated login (no "sign
// in with your Microsoft account" flow anywhere in this app) - per explicit
// instruction this should work for everyone automatically once set up, not
// require any individual person to log in. A tenant admin registers ONE
// Azure AD app (see docs/TEAMS_SYNC_SETUP.md) and grants it application
// permissions with admin consent; from then on this file requests tokens as
// that app itself, not as any specific person.
//
// The client secret is stored in teams_sync_config (see db/index.js) rather
// than an env var, the same way each office's tardy_sync_api_key lives in
// the offices table - it's something an admin sets from the dashboard, not
// something that requires editing server files/redeploying to rotate.

const { db } = require('../db');

let cachedToken = null; // { accessToken, expiresAt }

function getConfig() {
  const row = db.prepare('SELECT * FROM teams_sync_config WHERE id = 1').get();
  if (!row) return { tenantId: null, clientId: null, clientSecret: null, enabled: false, updatedAt: null };
  return {
    tenantId: row.tenant_id,
    clientId: row.client_id,
    clientSecret: row.client_secret,
    enabled: !!row.enabled,
    updatedAt: row.updated_at,
  };
}

function setConfig({ tenantId, clientId, clientSecret, enabled }) {
  cachedToken = null; // credentials changed - never reuse a token acquired under the old ones
  db.prepare(
    `INSERT INTO teams_sync_config (id, tenant_id, client_id, client_secret, enabled, updated_at)
     VALUES (1, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       tenant_id = excluded.tenant_id,
       client_id = excluded.client_id,
       -- A blank secret in the save request means "keep the existing one" -
       -- the dashboard never re-displays the real secret after it's saved
       -- (see routes/teamsSync.js maskToken use), so re-saving the tenant/
       -- client id alone (e.g. just flipping "enabled") must not wipe it.
       client_secret = CASE WHEN excluded.client_secret IS NULL OR excluded.client_secret = '' THEN teams_sync_config.client_secret ELSE excluded.client_secret END,
       enabled = excluded.enabled,
       updated_at = excluded.updated_at`
  ).run(tenantId || null, clientId || null, clientSecret || null, enabled ? 1 : 0, Date.now());
}

function isConfigured() {
  const c = getConfig();
  return !!(c.tenantId && c.clientId && c.clientSecret);
}

// Client-credentials ("app-only") token from Microsoft's v2 endpoint - see
// https://learn.microsoft.com/entra/identity-platform/v2-oauth2-client-creds-grant-flow.
// Cached until 60s before its real expiry so a sync run never straddles a
// token expiring mid-request.
async function getAppToken() {
  const { tenantId, clientId, clientSecret } = getConfig();
  if (!tenantId || !clientId || !clientSecret) {
    throw new Error('Teams sync is not configured yet - set the Tenant ID, Client ID, and Client Secret first.');
  }

  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) {
    return cachedToken.accessToken;
  }

  const url = `https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`;
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    scope: 'https://graph.microsoft.com/.default',
    grant_type: 'client_credentials',
  });

  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    // error_description is Microsoft's own human-readable explanation (wrong
    // secret, admin consent not granted, tenant id typo, etc.) - surfaced
    // as-is so the dashboard's "Sync Health" can show the REAL reason
    // instead of a generic "failed".
    throw new Error(data.error_description || data.error || `Microsoft token request failed (${res.status})`);
  }

  cachedToken = { accessToken: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 };
  return cachedToken.accessToken;
}

// Thin wrapper every Graph call in teamsSync.js goes through - attaches the
// app token, and turns a non-2xx response into a real Error with Microsoft's
// own error message (Graph errors come back as {error:{code,message}}).
async function graphFetch(path, options = {}) {
  const token = await getAppToken();
  const url = path.startsWith('https://') ? path : `https://graph.microsoft.com/v1.0${path}`;
  const res = await fetch(url, { ...options, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(options.headers || {}) } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error?.message || `Microsoft Graph request failed (${res.status})`);
  }
  return data;
}

module.exports = { getConfig, setConfig, isConfigured, getAppToken, graphFetch };
