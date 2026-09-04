import { useEffect, useState } from 'react';
import { apiFetch } from '../api.js';

function FilePicker({ title, files, loading, error, selectedId, onSelect, onRefresh, selecting, shareResult }) {
  return (
    <div>
      <div className="button-row" style={{ marginTop: 0, justifyContent: 'space-between' }}>
        <h3 style={{ margin: 0 }}>{title}</h3>
        <button className="secondary" onClick={onRefresh} disabled={loading}>
          {loading ? 'Loading…' : 'Refresh'}
        </button>
      </div>
      {error && <p className="status-line error">{error}</p>}
      {!error && files.length === 0 && !loading && <p className="muted">Nothing found in your Drive yet.</p>}
      {files.length > 0 && (
        <div className="table-scroll">
          <table>
            <tbody>
              {files.map((f) => (
                <tr key={f.id}>
                  <td style={{ fontWeight: f.id === selectedId ? 600 : 400 }}>{f.name}</td>
                  <td style={{ textAlign: 'right' }}>
                    {f.id === selectedId ? (
                      <span className="badge success">✅ In use</span>
                    ) : (
                      <button
                        className="secondary"
                        disabled={selecting === f.id}
                        onClick={() => onSelect(f.id, f.name)}
                      >
                        {selecting === f.id ? 'Selecting…' : 'Use this'}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {shareResult && (
        <p className={`status-line ${shareResult.shared ? 'success' : 'error'}`}>
          {shareResult.shared
            ? `✅ Shared with service account (${shareResult.serviceAccountEmail}).`
            : `⚠️ Selected, but could not auto-share: ${shareResult.reason}${shareResult.serviceAccountEmail ? ` — share it manually with ${shareResult.serviceAccountEmail}.` : ''}`}
        </p>
      )}
    </div>
  );
}

export default function GoogleIntegration() {
  const [spreadsheetId, setSpreadsheetId] = useState('');
  const [driveFolderId, setDriveFolderId] = useState('');
  const [serviceAccountConfigured, setServiceAccountConfigured] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [statusMsg, setStatusMsg] = useState(null);
  const [testResult, setTestResult] = useState(null);

  const [oauth, setOauth] = useState({ appConfigured: false, connected: false, email: null });
  const [redirectBanner, setRedirectBanner] = useState(null);
  const [signingIn, setSigningIn] = useState(false);

  const [sheetFiles, setSheetFiles] = useState([]);
  const [sheetFilesLoading, setSheetFilesLoading] = useState(false);
  const [sheetFilesError, setSheetFilesError] = useState(null);
  const [selectingSheet, setSelectingSheet] = useState(null);
  const [sheetShareResult, setSheetShareResult] = useState(null);

  const [folderFiles, setFolderFiles] = useState([]);
  const [folderFilesLoading, setFolderFilesLoading] = useState(false);
  const [folderFilesError, setFolderFilesError] = useState(null);
  const [selectingFolder, setSelectingFolder] = useState(null);
  const [folderShareResult, setFolderShareResult] = useState(null);

  function loadGoogleConfig() {
    apiFetch('/admin/google').then((data) => {
      setSpreadsheetId(data.spreadsheetId || '');
      setDriveFolderId(data.driveFolderId || '');
      setServiceAccountConfigured(data.serviceAccountConfigured);
    });
  }

  function loadOAuthStatus() {
    apiFetch('/admin/google-oauth/status').then(setOauth);
  }

  function loadSpreadsheets() {
    setSheetFilesLoading(true);
    setSheetFilesError(null);
    apiFetch('/admin/google-oauth/spreadsheets')
      .then((data) => setSheetFiles(data.files))
      .catch((err) => setSheetFilesError(err.message))
      .finally(() => setSheetFilesLoading(false));
  }

  function loadFolders() {
    setFolderFilesLoading(true);
    setFolderFilesError(null);
    apiFetch('/admin/google-oauth/folders')
      .then((data) => setFolderFiles(data.files))
      .catch((err) => setFolderFilesError(err.message))
      .finally(() => setFolderFilesLoading(false));
  }

  useEffect(() => {
    loadGoogleConfig();
    loadOAuthStatus();

    const params = new URLSearchParams(window.location.search);
    const result = params.get('google_oauth');
    if (result) {
      const message = params.get('google_oauth_message');
      setRedirectBanner({
        ok: result === 'success',
        text: result === 'success' ? 'Signed in with Google successfully.' : message || 'Google sign-in failed.',
      });
      window.history.replaceState({}, '', window.location.pathname);
      loadOAuthStatus();
    }
  }, []);

  useEffect(() => {
    if (oauth.connected) {
      loadSpreadsheets();
      loadFolders();
    }
  }, [oauth.connected]);

  async function handleSignIn() {
    setSigningIn(true);
    try {
      const { authUrl } = await apiFetch('/admin/google-oauth/start');
      window.location.href = authUrl;
    } catch (err) {
      setRedirectBanner({ ok: false, text: err.message });
      setSigningIn(false);
    }
  }

  async function handleDisconnect() {
    await apiFetch('/admin/google-oauth/disconnect', { method: 'POST' });
    setSheetFiles([]);
    setFolderFiles([]);
    loadOAuthStatus();
  }

  async function handleSelectSheet(fileId) {
    setSelectingSheet(fileId);
    setSheetShareResult(null);
    try {
      const result = await apiFetch('/admin/google-oauth/select-spreadsheet', {
        method: 'POST',
        body: JSON.stringify({ fileId }),
      });
      setSpreadsheetId(result.spreadsheetId);
      setSheetShareResult(result.shareResult);
    } catch (err) {
      setSheetShareResult({ shared: false, reason: err.message });
    } finally {
      setSelectingSheet(null);
    }
  }

  async function handleSelectFolder(fileId) {
    setSelectingFolder(fileId);
    setFolderShareResult(null);
    try {
      const result = await apiFetch('/admin/google-oauth/select-folder', {
        method: 'POST',
        body: JSON.stringify({ fileId }),
      });
      setDriveFolderId(result.driveFolderId);
      setFolderShareResult(result.shareResult);
    } catch (err) {
      setFolderShareResult({ shared: false, reason: err.message });
    } finally {
      setSelectingFolder(null);
    }
  }

  async function handleSave() {
    setSaving(true);
    setStatusMsg(null);
    try {
      await apiFetch('/admin/google', {
        method: 'PUT',
        body: JSON.stringify({ spreadsheetId, driveFolderId }),
      });
      setStatusMsg({ ok: true, text: 'Saved.' });
    } catch (err) {
      setStatusMsg({ ok: false, text: err.message });
    } finally {
      setSaving(false);
    }
  }

  async function handleTest() {
    setTesting(true);
    setTestResult(null);
    try {
      const result = await apiFetch('/admin/google/test', { method: 'POST' });
      setTestResult(result);
    } catch (err) {
      setTestResult({ sheets: { ok: false, error: err.message }, drive: { ok: false, error: err.message } });
    } finally {
      setTesting(false);
    }
  }

  return (
    <>
      <div className="card">
        <h2>Sign in with Google</h2>

        {redirectBanner && (
          <p className={`status-line ${redirectBanner.ok ? 'success' : 'error'}`}>{redirectBanner.text}</p>
        )}

        {!oauth.appConfigured && (
          <div className="notice">
            Google sign-in isn't set up on the backend yet. Create an OAuth 2.0 Client ID (Web application) in
            Google Cloud Console, then set <code>GOOGLE_OAUTH_CLIENT_ID</code> and{' '}
            <code>GOOGLE_OAUTH_CLIENT_SECRET</code> in the backend's <code>.env</code> (see <code>.env.example</code>{' '}
            for the exact redirect URI to register). This step isn't required — you can always paste IDs manually
            below instead.
          </div>
        )}

        {oauth.appConfigured && !oauth.connected && (
          <div className="button-row">
            <button onClick={handleSignIn} disabled={signingIn}>
              {signingIn ? 'Redirecting…' : 'Sign in with Google'}
            </button>
          </div>
        )}

        {oauth.connected && (
          <>
            <div className="button-row" style={{ justifyContent: 'space-between' }}>
              <span className="badge success">✅ Connected as {oauth.email}</span>
              <button className="secondary" onClick={handleDisconnect}>Disconnect</button>
            </div>

            <div className="grid-cards" style={{ marginTop: 16 }}>
              <FilePicker
                title="Your Spreadsheets"
                files={sheetFiles}
                loading={sheetFilesLoading}
                error={sheetFilesError}
                selectedId={spreadsheetId}
                onSelect={handleSelectSheet}
                onRefresh={loadSpreadsheets}
                selecting={selectingSheet}
                shareResult={sheetShareResult}
              />
              <FilePicker
                title="Your Drive Folders"
                files={folderFiles}
                loading={folderFilesLoading}
                error={folderFilesError}
                selectedId={driveFolderId}
                onSelect={handleSelectFolder}
                onRefresh={loadFolders}
                selecting={selectingFolder}
                shareResult={folderShareResult}
              />
            </div>
          </>
        )}
      </div>

      <div className="card">
        <h2>Google Integration</h2>
        {!serviceAccountConfigured && (
          <div className="notice">
            No Google service account detected. Set <code>GOOGLE_SERVICE_ACCOUNT_KEY_FILE</code> or{' '}
            <code>GOOGLE_SERVICE_ACCOUNT_JSON</code> in the backend's <code>.env</code>, then share the Sheet + Drive
            folder with that service account's email address (or use "Sign in with Google" above to do this
            automatically).
          </div>
        )}

        <label>Spreadsheet ID</label>
        <input type="text" value={spreadsheetId} onChange={(e) => setSpreadsheetId(e.target.value)} placeholder="from the sheet's URL, or picked above" />

        <label>Drive Folder ID</label>
        <input type="text" value={driveFolderId} onChange={(e) => setDriveFolderId(e.target.value)} placeholder="from the folder's URL, or picked above" />

        <div className="button-row">
          <button onClick={handleSave} disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
          <button className="secondary" onClick={handleTest} disabled={testing}>
            {testing ? 'Testing…' : 'Test Connection'}
          </button>
        </div>
        {statusMsg && <p className={`status-line ${statusMsg.ok ? 'success' : 'error'}`}>{statusMsg.text}</p>}

        {testResult && (
          <div style={{ marginTop: 12 }}>
            <p className={`status-line ${testResult.sheets.ok ? 'success' : 'error'}`}>
              Sheets: {testResult.sheets.ok ? `✅ Connected — "${testResult.sheets.title}" (tabs: ${testResult.sheets.tabs.join(', ')})` : `❌ ${testResult.sheets.error}`}
            </p>
            <p className={`status-line ${testResult.drive.ok ? 'success' : 'error'}`}>
              Drive: {testResult.drive.ok ? `✅ Connected — folder "${testResult.drive.folderName}"` : `❌ ${testResult.drive.error}`}
            </p>
          </div>
        )}
      </div>
    </>
  );
}
