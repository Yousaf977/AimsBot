const fs = require('fs');
const path = require('path');
const { google } = require('googleapis');

const SCOPES = [
  'https://www.googleapis.com/auth/spreadsheets',
  'https://www.googleapis.com/auth/drive',
];

let authClient = null;

// Supports either a JSON key file on disk (GOOGLE_SERVICE_ACCOUNT_KEY_FILE)
// or the raw JSON pasted into GOOGLE_SERVICE_ACCOUNT_JSON - whichever is
// present. Returns null (never throws) if neither is configured, so callers
// can degrade to a clear "not configured" error instead of crashing the
// whole server on boot before credentials exist.
function loadCredentials() {
  if (process.env.GOOGLE_SERVICE_ACCOUNT_JSON) {
    try {
      return JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
    } catch (err) {
      console.error('[google] GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON:', err.message);
      return null;
    }
  }

  const keyFile = process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE || './service-account.json';
  const resolved = path.isAbsolute(keyFile) ? keyFile : path.join(__dirname, '..', '..', keyFile);
  if (fs.existsSync(resolved)) {
    try {
      return JSON.parse(fs.readFileSync(resolved, 'utf8'));
    } catch (err) {
      console.error(`[google] Failed to parse ${resolved}:`, err.message);
      return null;
    }
  }

  return null;
}

function getAuthClient() {
  if (authClient) return authClient;
  const credentials = loadCredentials();
  if (!credentials) return null;

  authClient = new google.auth.GoogleAuth({ credentials, scopes: SCOPES });
  return authClient;
}

function isConfigured() {
  return getAuthClient() !== null;
}

// Used by the Google OAuth "sign in with your own Google account" flow
// (googleOAuth.js) to auto-share a newly-selected spreadsheet/folder with
// the service account, since the service account itself has no access to
// anything until someone explicitly shares it.
function getServiceAccountEmail() {
  const credentials = loadCredentials();
  return credentials ? credentials.client_email : null;
}

module.exports = { getAuthClient, isConfigured, getServiceAccountEmail };
