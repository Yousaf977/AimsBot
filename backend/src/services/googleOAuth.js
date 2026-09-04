const crypto = require('crypto');
const { google } = require('googleapis');
const { getConfig, setConfig } = require('../db');
const { getServiceAccountEmail } = require('./googleAuth');

// This is a SEPARATE auth path from the headless service account in
// googleAuth.js. It lets the business owner sign in with their own Google
// account in the browser so the Admin Panel can list their spreadsheets/
// folders and let them pick one, instead of hunting down IDs from a URL.
// The bot itself keeps using the service account for all day-to-day reads/
// writes - this flow is only used interactively, at setup time, to (a)
// discover the right IDs and (b) auto-share the chosen file with the
// service account so it actually has access afterward.

const SCOPES = [
  'https://www.googleapis.com/auth/drive',
  'https://www.googleapis.com/auth/userinfo.email',
  'openid',
];

const TOKENS_CONFIG_KEY = 'google_oauth_tokens';
const STATE_CONFIG_KEY = 'google_oauth_state';

function isOAuthAppConfigured() {
  return !!(process.env.GOOGLE_OAUTH_CLIENT_ID && process.env.GOOGLE_OAUTH_CLIENT_SECRET);
}

function getRedirectUri() {
  return process.env.GOOGLE_OAUTH_REDIRECT_URI || 'http://localhost:3000/api/google-oauth/callback';
}

function buildClient() {
  if (!isOAuthAppConfigured()) return null;

  const client = new google.auth.OAuth2(
    process.env.GOOGLE_OAUTH_CLIENT_ID,
    process.env.GOOGLE_OAUTH_CLIENT_SECRET,
    getRedirectUri()
  );

  const stored = getConfig(TOKENS_CONFIG_KEY, null);
  if (stored) client.setCredentials(stored);

  // googleapis silently refreshes expired access tokens using the refresh
  // token - persist whatever comes back so we don't lose it on restart.
  client.on('tokens', (tokens) => {
    const merged = { ...(getConfig(TOKENS_CONFIG_KEY, {}) || {}), ...tokens };
    setConfig(TOKENS_CONFIG_KEY, merged);
  });

  return client;
}

function isConnected() {
  const stored = getConfig(TOKENS_CONFIG_KEY, null);
  return !!(stored && stored.refresh_token);
}

function getConnectedEmail() {
  const stored = getConfig(TOKENS_CONFIG_KEY, null);
  return stored?.email || null;
}

// Bare service accounts have NO Drive storage quota of their own (Google
// will reject file uploads with "Service Accounts do not have storage
// quota" unless using a paid Shared Drive) - so CV uploads specifically
// must run as the signed-in personal Google account instead, which does
// have real quota. Returns null if not connected.
function getDriveAuthClient() {
  return isConnected() ? buildClient() : null;
}

// Generates the Google consent-screen URL and stashes a random state value
// to check on the callback (basic CSRF protection - this app has a single
// admin session, so a matching nonce is sufficient here).
function generateAuthUrl() {
  const client = buildClient();
  if (!client) throw new Error('GOOGLE_OAUTH_CLIENT_ID/SECRET are not configured on the backend.');

  const state = crypto.randomBytes(16).toString('hex');
  setConfig(STATE_CONFIG_KEY, state);

  return client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent', // forces a refresh_token every time, keeps this simple
    scope: SCOPES,
    state,
  });
}

function verifyState(state) {
  const expected = getConfig(STATE_CONFIG_KEY, null);
  return !!expected && expected === state;
}

async function exchangeCodeForTokens(code) {
  const client = buildClient();
  if (!client) throw new Error('GOOGLE_OAUTH_CLIENT_ID/SECRET are not configured on the backend.');

  const { tokens } = await client.getToken(code);
  client.setCredentials(tokens);

  const oauth2 = google.oauth2({ auth: client, version: 'v2' });
  const { data } = await oauth2.userinfo.get();

  const merged = { ...tokens, email: data.email };
  setConfig(TOKENS_CONFIG_KEY, merged);
  setConfig(STATE_CONFIG_KEY, null);
  return merged;
}

function disconnect() {
  setConfig(TOKENS_CONFIG_KEY, null);
}

async function listFiles(mimeType) {
  const client = buildClient();
  if (!client || !isConnected()) throw new Error('Not signed in with Google yet.');

  const drive = google.drive({ version: 'v3', auth: client });
  const res = await drive.files.list({
    q: `mimeType='${mimeType}' and trashed=false`,
    fields: 'files(id, name, modifiedTime)',
    orderBy: 'modifiedTime desc',
    pageSize: 50,
  });
  return res.data.files || [];
}

function listSpreadsheets() {
  return listFiles('application/vnd.google-apps.spreadsheet');
}

function listFolders() {
  return listFiles('application/vnd.google-apps.folder');
}

// Grants the service account Editor access to the chosen file, using the
// signed-in user's own OAuth permissions (they own or can already edit the
// file, since it showed up in their file list). Never throws - a sharing
// failure shouldn't block saving the ID, it just means the admin needs to
// share it manually afterward, so we surface that as a warning instead.
async function shareWithServiceAccount(fileId) {
  const serviceAccountEmail = getServiceAccountEmail();
  if (!serviceAccountEmail) {
    return { shared: false, reason: 'No service account is configured on the backend yet.' };
  }

  const client = buildClient();
  if (!client || !isConnected()) {
    return { shared: false, reason: 'Not signed in with Google.' };
  }

  try {
    const drive = google.drive({ version: 'v3', auth: client });
    await drive.permissions.create({
      fileId,
      requestBody: { role: 'writer', type: 'user', emailAddress: serviceAccountEmail },
      sendNotificationEmail: false,
    });
    return { shared: true, serviceAccountEmail };
  } catch (err) {
    return { shared: false, reason: err.message, serviceAccountEmail };
  }
}

module.exports = {
  isOAuthAppConfigured,
  isConnected,
  getConnectedEmail,
  getDriveAuthClient,
  generateAuthUrl,
  verifyState,
  exchangeCodeForTokens,
  disconnect,
  listSpreadsheets,
  listFolders,
  shareWithServiceAccount,
};
