const crypto = require('crypto');
const { db } = require('../db');

// Stores chat media (images/documents seen in the Conversations inbox)
// directly in our own SQLite DB, served back via the public /api/media
// route (see server.js + routes/media.js) - independent of Google Drive,
// which is a separate, single-tenant OAuth grant that gets invalidated
// whenever "Sign in with Google" is redone in a different environment.
function saveMedia({ buffer, mimeType, filename }) {
  const id = crypto.randomBytes(16).toString('hex');
  db.prepare(
    'INSERT INTO media_files (id, mime_type, filename, data, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run(id, mimeType, filename || null, buffer, Date.now());
  return id;
}

function getMedia(id) {
  const row = db.prepare('SELECT mime_type, filename, data FROM media_files WHERE id = ?').get(id);
  if (!row) return null;
  return { mimeType: row.mime_type, filename: row.filename, data: row.data };
}

module.exports = { saveMedia, getMedia };
