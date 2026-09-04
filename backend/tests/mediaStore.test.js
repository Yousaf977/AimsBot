// services/mediaStore.js: local, DB-backed storage for chat media previews,
// deliberately independent of Google Drive (see routes/media.js for why).

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-mediastore-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;

const mediaStore = require('../src/services/mediaStore');

test.after(() => {
  try {
    fs.unlinkSync(tmpDbPath);
    fs.unlinkSync(`${tmpDbPath}-wal`);
    fs.unlinkSync(`${tmpDbPath}-shm`);
  } catch {
    /* best effort cleanup */
  }
});

test('saveMedia + getMedia round-trips bytes, mime type, and filename exactly', () => {
  const id = mediaStore.saveMedia({ buffer: Buffer.from('some binary bytes'), mimeType: 'image/png', filename: 'photo.png' });
  const stored = mediaStore.getMedia(id);
  assert.equal(Buffer.from(stored.data).toString(), 'some binary bytes');
  assert.equal(stored.mimeType, 'image/png');
  assert.equal(stored.filename, 'photo.png');
});

test('two saves never collide on id, even for identical content', () => {
  const id1 = mediaStore.saveMedia({ buffer: Buffer.from('same'), mimeType: 'image/png', filename: 'a.png' });
  const id2 = mediaStore.saveMedia({ buffer: Buffer.from('same'), mimeType: 'image/png', filename: 'a.png' });
  assert.notEqual(id1, id2);
});

test('a nonexistent id returns null, not a crash', () => {
  assert.equal(mediaStore.getMedia('deadbeefdeadbeefdeadbeefdeadbeef'), null);
});
