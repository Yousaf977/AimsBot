const { google } = require('googleapis');
const { Readable } = require('stream');
const { getAuthClient } = require('./googleAuth');
const googleOAuth = require('./googleOAuth');
const { getConfig, setConfig } = require('../db');

function getServiceAccountDrive() {
  const auth = getAuthClient();
  if (!auth) return null;
  return google.drive({ version: 'v3', auth });
}

// Bare (non-Workspace) service accounts have NO Drive storage quota of
// their own - Google rejects file creation with "Service Accounts do not
// have storage quota" unless writing into a paid Shared Drive. The signed-in
// personal Google account (via "Sign in with Google") DOES have real quota
// and already owns the office folders, so uploads run as that user instead.
function getUploadDrive() {
  const client = googleOAuth.getDriveAuthClient();
  if (!client) return null;
  return google.drive({ version: 'v3', auth: client });
}

// Every CV also lands in one shared "All CVs" folder (in addition to its
// office-specific folder) so admins have a single place to see every CV
// received across all offices and channels. Created once, lazily, then its
// ID is cached in config. NOTE: Google now rejects giving a file more than
// one parent ("Increasing the number of parents is not allowed") - a real
// second file location has to be a shortcut (mimeType
// application/vnd.google-apps.shortcut) pointing at the original file, not
// a second parent on the same file.
async function getOrCreateAllCvsFolder(drive) {
  const cached = getConfig('all_cvs_folder_id', '');
  if (cached) return cached;

  const folder = await drive.files.create({
    requestBody: { name: 'All CVs - Aims Bot', mimeType: 'application/vnd.google-apps.folder' },
    fields: 'id',
  });
  setConfig('all_cvs_folder_id', folder.data.id);
  return folder.data.id;
}

// Uploads a CV of ANY file type (per spec - never reject a format), sets
// "Anyone with the link - Viewer" sharing, and returns a webViewLink.
// Retries up to 2 additional times (3 attempts total) on transient failure
// before giving up, per spec Section 5.
//
// `folderId` is normally the office folder matching the candidate's
// selected living city (resolved by the caller); falls back to the single
// shared Drive Folder ID in Admin > Google Integration if the office has
// none of its own configured.
async function uploadCv({ buffer, mimeType, filename, folderId }) {
  const drive = getUploadDrive();
  if (!drive) {
    throw new Error(
      'CV upload requires "Sign in with Google" to be connected in Admin > Google Integration - a bare service account has no Drive storage quota and cannot upload files.'
    );
  }

  const targetFolderId = folderId || getConfig('drive_folder_id', '') || process.env.GOOGLE_DRIVE_FOLDER_ID;
  if (!targetFolderId) throw new Error('No Google Drive folder ID configured for this office.');

  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const fileMetadata = { name: filename, parents: [targetFolderId] };
      const media = { mimeType, body: Readable.from(buffer) };

      const file = await drive.files.create({
        requestBody: fileMetadata,
        media,
        fields: 'id, webViewLink',
      });

      await drive.permissions.create({
        fileId: file.data.id,
        requestBody: { role: 'reader', type: 'anyone' },
      });

      const fresh = await drive.files.get({ fileId: file.data.id, fields: 'id, webViewLink' });

      try {
        const allCvsFolderId = await getOrCreateAllCvsFolder(drive);
        await drive.files.create({
          requestBody: {
            name: filename,
            parents: [allCvsFolderId],
            mimeType: 'application/vnd.google-apps.shortcut',
            shortcutDetails: { targetId: fresh.data.id },
          },
          fields: 'id',
        });
      } catch (shortcutErr) {
        // Non-fatal - the CV is already safely uploaded to its office folder
        // and the candidate's Sheet row/link is unaffected either way.
        console.error('[drive] Failed to add shortcut to All CVs folder:', shortcutErr.message);
      }

      return { fileId: fresh.data.id, link: fresh.data.webViewLink };
    } catch (err) {
      lastError = err;
      console.error(`[drive] Upload attempt ${attempt}/3 failed:`, err.message);
    }
  }

  throw lastError || new Error('CV upload failed after 3 attempts.');
}

async function testConnection(folderId) {
  const drive = getUploadDrive() || getServiceAccountDrive();
  if (!drive) return { ok: false, error: 'Neither "Sign in with Google" nor a service account is configured.' };

  const targetFolderId = folderId || getConfig('drive_folder_id', '') || process.env.GOOGLE_DRIVE_FOLDER_ID;
  if (!targetFolderId) return { ok: false, error: 'No Drive folder ID configured.' };

  try {
    const res = await drive.files.get({ fileId: targetFolderId, fields: 'id, name, mimeType' });
    if (res.data.mimeType !== 'application/vnd.google-apps.folder') {
      return { ok: false, error: 'Configured Drive Folder ID does not point to a folder.' };
    }
    return { ok: true, folderName: res.data.name };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

module.exports = { uploadCv, testConnection };
