// routes/media.js: the public GET /api/media/:id endpoint the dashboard's
// <img>/<a> tags hit directly (no Basic Auth header possible on those, so
// this route is intentionally unauthenticated - see the route file for why).

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-mediaroute-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;

const express = require('express');
const mediaStore = require('../src/services/mediaStore');
const mediaRouter = require('../src/routes/media');

const app = express();
app.use('/api/media', mediaRouter);

let server;
let baseUrl;

test.before(async () => {
  server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  try {
    fs.unlinkSync(tmpDbPath);
    fs.unlinkSync(`${tmpDbPath}-wal`);
    fs.unlinkSync(`${tmpDbPath}-shm`);
  } catch {
    /* best effort cleanup */
  }
});

test('GET /api/media/:id serves the exact bytes with the right content type, no auth required', async () => {
  const id = mediaStore.saveMedia({ buffer: Buffer.from('png-bytes-here'), mimeType: 'image/png', filename: 'shot.png' });

  const res = await fetch(`${baseUrl}/api/media/${id}`); // no Authorization header at all
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.match(res.headers.get('content-disposition') || '', /shot\.png/);
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.equal(bytes.toString(), 'png-bytes-here');
});

// Regression coverage for the stored-XSS fix: a candidate's "document" media
// isn't something we control the declared mime type of - a malicious .html
// or SVG-with-<script> attachment must NEVER be served `inline` with its
// original content type, since opening it from the dashboard's "View
// attachment" link would execute it as our own origin and could read the
// dashboard's login credentials straight out of sessionStorage.
test('a text/html "document" is forced to download as application/octet-stream, never rendered inline', async () => {
  const id = mediaStore.saveMedia({
    buffer: Buffer.from('<script>alert(document.domain)</script>'),
    mimeType: 'text/html',
    filename: 'evil.html',
  });

  const res = await fetch(`${baseUrl}/api/media/${id}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/octet-stream');
  assert.match(res.headers.get('content-disposition') || '', /^attachment/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
});

test('a PDF "document" is also forced to download, not rendered inline', async () => {
  const id = mediaStore.saveMedia({ buffer: Buffer.from('%PDF-1.4 fake'), mimeType: 'application/pdf', filename: 'cv.pdf' });
  const res = await fetch(`${baseUrl}/api/media/${id}`);
  assert.equal(res.headers.get('content-type'), 'application/octet-stream');
  assert.match(res.headers.get('content-disposition') || '', /^attachment/);
});

test('known-safe image/audio types are still served inline as before (no regression)', async () => {
  const imgId = mediaStore.saveMedia({ buffer: Buffer.from('png'), mimeType: 'image/png', filename: 'a.png' });
  const imgRes = await fetch(`${baseUrl}/api/media/${imgId}`);
  assert.equal(imgRes.headers.get('content-type'), 'image/png');
  assert.match(imgRes.headers.get('content-disposition') || '', /^inline/);

  const audioId = mediaStore.saveMedia({ buffer: Buffer.from('ogg'), mimeType: 'audio/ogg', filename: 'a.ogg' });
  const audioRes = await fetch(`${baseUrl}/api/media/${audioId}`);
  assert.equal(audioRes.headers.get('content-type'), 'audio/ogg');
  assert.match(audioRes.headers.get('content-disposition') || '', /^inline/);
});

test('GET /api/media/:id for an unknown id returns 404, not a crash', async () => {
  const res = await fetch(`${baseUrl}/api/media/nonexistent00000000000000000000`);
  assert.equal(res.status, 404);
});

test('a request with no Range header still gets the full file with Accept-Ranges advertised', async () => {
  const id = mediaStore.saveMedia({ buffer: Buffer.from('0123456789'), mimeType: 'audio/ogg', filename: 'voice.ogg' });
  const res = await fetch(`${baseUrl}/api/media/${id}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('accept-ranges'), 'bytes');
  assert.equal(res.headers.get('content-length'), '10');
  assert.equal(await res.text(), '0123456789');
});

test('a partial Range request returns 206 with exactly the requested byte slice - what <audio> elements rely on for duration/seeking', async () => {
  const id = mediaStore.saveMedia({ buffer: Buffer.from('0123456789'), mimeType: 'audio/ogg', filename: 'voice.ogg' });

  const res = await fetch(`${baseUrl}/api/media/${id}`, { headers: { Range: 'bytes=2-5' } });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('content-range'), 'bytes 2-5/10');
  assert.equal(res.headers.get('content-length'), '4');
  assert.equal(await res.text(), '2345');
});

test('an open-ended Range request (bytes=5-) returns everything from that offset to the end', async () => {
  const id = mediaStore.saveMedia({ buffer: Buffer.from('0123456789'), mimeType: 'audio/ogg', filename: 'voice.ogg' });

  const res = await fetch(`${baseUrl}/api/media/${id}`, { headers: { Range: 'bytes=5-' } });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('content-range'), 'bytes 5-9/10');
  assert.equal(await res.text(), '56789');
});

test('an out-of-range Range request gets a clean 416, not a crash', async () => {
  const id = mediaStore.saveMedia({ buffer: Buffer.from('0123456789'), mimeType: 'audio/ogg', filename: 'voice.ogg' });

  const res = await fetch(`${baseUrl}/api/media/${id}`, { headers: { Range: 'bytes=50-60' } });
  assert.equal(res.status, 416);
  assert.equal(res.headers.get('content-range'), 'bytes */10');
});
