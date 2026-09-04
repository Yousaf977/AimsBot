// Covers HR sending a real file (image/document) from the Conversations
// dashboard while a chat is in human takeover:
//  - uploads to WhatsApp (to actually deliver it) AND saves a copy in our
//    own DB via mediaStore (so the dashboard itself has a real, permanent
//    preview - same rendering as inbound media, and independent of Google
//    Drive's OAuth token - see services/mediaStore.js)
//  - office-scoping is still enforced exactly like the text reply route
//  - full HTTP round trip through the real Express app with an actual
//    multipart file upload

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-mediareply-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;
process.env.GROQ_API_KEY = '';
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'admin-pw-for-media-test';

const express = require('express');
const { db } = require('../src/db');
const whatsapp = require('../src/services/whatsapp');
const mediaStore = require('../src/services/mediaStore');
const audioTranscode = require('../src/services/audioTranscode');
const conversationsAdmin = require('../src/services/conversationsAdmin');
const { adminAuth } = require('../src/routes/adminAuth');
const adminRouter = require('../src/routes/admin');
const mediaRouter = require('../src/routes/media');

const uploadCalls = [];
const sendCalls = [];
whatsapp.uploadMedia = async (city, { buffer, mimeType, filename }) => {
  uploadCalls.push({ city, size: buffer.length, buffer, mimeType, filename });
  return 'MEDIA_ID_123';
};
whatsapp.sendMediaMessage = async (city, to, { mediaId, type, filename }) => {
  sendCalls.push({ city, to, mediaId, type, filename });
  return { messages: [{ id: 'mock' }] };
};

for (const city of ['Faisalabad', 'Lahore']) {
  db.prepare('UPDATE offices SET phone_number_id = ?, access_token = ? WHERE city = ?').run(
    `pnid-${city}`,
    `token-${city}`,
    city
  );
}

const now = Date.now();
db.prepare(
  `INSERT INTO conversations (contact_id, channel, office, stage, data, application_completed, created_at, last_active_at, human_takeover)
   VALUES (?, 'whatsapp', 'Faisalabad', 'MAIN_MENU', '{}', 0, ?, ?, 1)`
).run('+923005551234', now, now);

test.after(() => {
  try {
    fs.unlinkSync(tmpDbPath);
    fs.unlinkSync(`${tmpDbPath}-wal`);
    fs.unlinkSync(`${tmpDbPath}-shm`);
  } catch {
    /* best effort cleanup */
  }
});

test('sendHumanMediaReply uploads to WhatsApp, sends it, and logs a real, retrievable media link', async () => {
  await conversationsAdmin.sendHumanMediaReply('+923005551234', 'Faisalabad', {
    buffer: Buffer.from('fake-image-bytes'),
    mimeType: 'image/jpeg',
    filename: 'photo.jpg',
    type: 'image',
  });

  assert.equal(uploadCalls[uploadCalls.length - 1].city, 'Faisalabad');
  assert.equal(sendCalls[sendCalls.length - 1].mediaId, 'MEDIA_ID_123');
  assert.equal(sendCalls[sendCalls.length - 1].type, 'image');

  const thread = conversationsAdmin.getThread('+923005551234', 'Faisalabad');
  const lastOut = [...thread].reverse().find((m) => m.direction === 'out');
  assert.match(lastOut.message, /^\/api\/media\/[0-9a-f]{32}\?type=image&name=photo\.jpg/);

  const id = lastOut.message.match(/\/api\/media\/([0-9a-f]{32})/)[1];
  const stored = mediaStore.getMedia(id);
  assert.equal(Buffer.from(stored.data).toString(), 'fake-image-bytes');
});

test('a document attachment logs a media link with type=document, not image', async () => {
  await conversationsAdmin.sendHumanMediaReply('+923005551234', 'Faisalabad', {
    buffer: Buffer.from('fake-pdf-bytes'),
    mimeType: 'application/pdf',
    filename: 'offer-letter.pdf',
    type: 'document',
  });

  const thread = conversationsAdmin.getThread('+923005551234', 'Faisalabad');
  const lastOut = [...thread].reverse().find((m) => m.direction === 'out');
  assert.match(lastOut.message, /^\/api\/media\/[0-9a-f]{32}\?type=document&name=offer-letter\.pdf/);
});

// A minimal valid 16-bit PCM WAV (0.2s silence) - stands in for whatever a
// browser's MediaRecorder produces (audio/webm in reality); what matters for
// this test is that it's NOT already an Ogg file, so a successful,
// real (non-mocked) ffmpeg transcode is required to reach WhatsApp at all.
function buildSilentWav() {
  const sampleRate = 8000;
  const numSamples = sampleRate / 5;
  const dataSize = numSamples * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);
  return buffer;
}

test('a voice note in a WhatsApp-incompatible format (like browser-recorded webm) is really transcoded to Ogg Opus before upload, AND stored for the dashboard as MP3', async () => {
  const wav = buildSilentWav();

  await conversationsAdmin.sendHumanMediaReply('+923005551234', 'Faisalabad', {
    buffer: wav,
    mimeType: 'audio/webm;codecs=opus', // what a real browser MediaRecorder sends
    filename: 'voice-note.webm',
    type: 'audio',
  });

  const uploaded = uploadCalls[uploadCalls.length - 1];
  assert.equal(uploaded.mimeType, 'audio/ogg'); // what WhatsApp actually receives
  assert.notEqual(uploaded.buffer, wav); // it was actually re-encoded, not passed through
  assert.equal(uploaded.buffer.subarray(0, 4).toString('ascii'), 'OggS'); // a real Ogg file, not just relabeled WAV bytes

  const thread = conversationsAdmin.getThread('+923005551234', 'Faisalabad');
  const lastOut = [...thread].reverse().find((m) => m.direction === 'out');
  assert.match(lastOut.message, /^\/api\/media\/[0-9a-f]{32}\?type=audio&name=voice-note\.webm/);

  // The dashboard's OWN copy is a SEPARATE, real MP3 transcode (not the Ogg
  // that went to WhatsApp) - Chrome's <audio> element doesn't reliably play
  // back Opus-in-Ogg, so the dashboard preview always gets MP3 instead.
  const id = lastOut.message.match(/\/api\/media\/([0-9a-f]{32})/)[1];
  const stored = mediaStore.getMedia(id);
  assert.equal(stored.mimeType, 'audio/mpeg');
  // A real MP3 frame starts with 0xFF (frame sync) - confirms genuine
  // re-encoding happened, not a relabeled copy of the Ogg bytes.
  assert.equal(Buffer.from(stored.data)[0], 0xff);
});

test('an already WhatsApp-compatible audio file (e.g. a real .ogg picked via file input) is sent to WhatsApp untouched, but the dashboard still gets its own MP3 copy', async () => {
  const ogg = await audioTranscode.transcodeToOggOpus(buildSilentWav()); // a genuine, valid Ogg Opus file

  await conversationsAdmin.sendHumanMediaReply('+923005551234', 'Faisalabad', {
    buffer: ogg,
    mimeType: 'audio/ogg',
    filename: 'clip.ogg',
    type: 'audio',
  });

  const uploaded = uploadCalls[uploadCalls.length - 1];
  assert.equal(uploaded.mimeType, 'audio/ogg');
  assert.equal(uploaded.buffer, ogg); // identically the same buffer - no transcode step ran for the WhatsApp upload

  // The dashboard copy is STILL transcoded to MP3 even though WhatsApp got
  // the original Ogg untouched - Chrome's own playback needs are independent
  // of what format was already acceptable to Meta.
  const thread = conversationsAdmin.getThread('+923005551234', 'Faisalabad');
  const lastOut = [...thread].reverse().find((m) => m.direction === 'out');
  const id = lastOut.message.match(/\/api\/media\/([0-9a-f]{32})/)[1];
  const stored = mediaStore.getMedia(id);
  assert.equal(stored.mimeType, 'audio/mpeg');
});

test('a different office cannot send media to a contact that isn\'t theirs', async () => {
  await assert.rejects(() =>
    conversationsAdmin.sendHumanMediaReply('+923005551234', 'Lahore', {
      buffer: Buffer.from('x'),
      mimeType: 'image/png',
      filename: 'x.png',
      type: 'image',
    })
  );
});

// --- Instagram/Messenger media replies -------------------------------------
// sendHumanMediaReply (the WhatsApp Conversations tab) is WhatsApp-only now -
// an Instagram/Messenger contact is never a valid target there, even once
// escalated to this exact office (see services/conversationsAdmin.js
// assertContactBelongsToOffice). Real Instagram/Messenger media replies go
// through sendSocialMediaReply (the Social Media Chats tab) instead - see
// below.

test('sendHumanMediaReply (Conversations tab) rejects an Instagram contact outright, even one escalated to this exact office', async () => {
  db.prepare(
    `INSERT INTO conversations (contact_id, channel, office, stage, data, application_completed, created_at, last_active_at, human_takeover)
     VALUES (?, 'instagram', 'Faisalabad', 'IDLE', '{}', 0, ?, ?, 1)`
  ).run('instagram:igsid777', Date.now(), Date.now());

  await assert.rejects(() =>
    conversationsAdmin.sendHumanMediaReply('instagram:igsid777', 'Faisalabad', {
      buffer: Buffer.from('x'),
      mimeType: 'image/png',
      filename: 'x.png',
      type: 'image',
    })
  );
});

test('sendSocialMediaReply (Social Media Chats tab) sends a media reply through metaMessaging.sendAttachment, not WhatsApp', async () => {
  // Social Media Chats is scoped by completed_city, not `office` (see
  // services/conversationsAdmin.js) - the fixture above only set `office`,
  // which assertIsSocialContact no longer consults at all.
  db.prepare("UPDATE conversations SET completed_city = 'Faisalabad' WHERE contact_id = 'instagram:igsid777'").run();

  const metaMessaging = require('../src/services/metaMessaging');
  const attachmentCalls = [];
  metaMessaging.sendAttachment = async (channel, recipientId, { url, type }) => {
    attachmentCalls.push({ channel, recipientId, url, type });
    return { message_id: 'meta-mock-id' };
  };

  process.env.PUBLIC_BASE_URL = 'https://example.ngrok-free.dev';

  const uploadCallsBefore = uploadCalls.length;
  await conversationsAdmin.sendSocialMediaReply('instagram:igsid777', 'Faisalabad', {
    buffer: Buffer.from('fake-image-bytes'),
    mimeType: 'image/png',
    filename: 'shot.png',
    type: 'image',
  });

  assert.equal(uploadCalls.length, uploadCallsBefore); // never touched whatsapp.uploadMedia
  assert.equal(attachmentCalls.length, 1);
  assert.equal(attachmentCalls[0].channel, 'instagram');
  assert.equal(attachmentCalls[0].recipientId, 'igsid777'); // prefix stripped
  assert.match(attachmentCalls[0].url, /^https:\/\/example\.ngrok-free\.dev\/api\/media\//);
  assert.equal(attachmentCalls[0].type, 'image');
});

test('trying to send a voice note to an Instagram/Messenger contact via sendSocialMediaReply is rejected with a clear error', async () => {
  await assert.rejects(
    () =>
      conversationsAdmin.sendSocialMediaReply('instagram:igsid777', 'Faisalabad', {
        buffer: Buffer.from('fake-audio-bytes'),
        mimeType: 'audio/webm',
        filename: 'voice.webm',
        type: 'audio',
      }),
/aren't supported for Instagram\/Messenger/
  );
});

// --- Full HTTP round trip with a real multipart upload ----------------------

const app = express();
app.use(express.json());
app.use('/api/media', mediaRouter);
app.use('/api/admin', adminAuth, adminRouter);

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
});

function authHeader(user, pass) {
  return { Authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}` };
}

test('POST /conversations/:contactId/reply-media accepts a real multipart file upload end-to-end, and the file is really fetchable back from /api/media', async () => {
  const form = new FormData();
  form.append('file', new Blob([Buffer.from('fake-image-bytes')], { type: 'image/jpeg' }), 'test.jpg');

  const res = await fetch(`${baseUrl}/api/admin/conversations/${encodeURIComponent('+923005551234')}/reply-media?office=Faisalabad`, {
    method: 'POST',
    headers: authHeader('admin', 'admin-pw-for-media-test'),
    body: form,
  });

  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);

  const thread = conversationsAdmin.getThread('+923005551234', 'Faisalabad');
  const lastOut = [...thread].reverse().find((m) => m.direction === 'out');
  assert.match(lastOut.message, /^\/api\/media\/[0-9a-f]{32}\?type=image&name=test\.jpg/);

  // The logged link is a REAL, working, unauthenticated URL - exactly what
  // the dashboard's <img src="..."> tag will hit.
  const mediaRes = await fetch(`${baseUrl}${lastOut.message}`);
  assert.equal(mediaRes.status, 200);
  assert.equal(mediaRes.headers.get('content-type'), 'image/jpeg');
  const bytes = Buffer.from(await mediaRes.arrayBuffer());
  assert.equal(bytes.toString(), 'fake-image-bytes');
});

test('POST /conversations/:contactId/reply-media rejects the wrong office over HTTP, not just at the service layer', async () => {
  const form = new FormData();
  form.append('file', new Blob([Buffer.from('x')], { type: 'image/png' }), 'x.png');

  const res = await fetch(`${baseUrl}/api/admin/conversations/${encodeURIComponent('+923005551234')}/reply-media?office=Lahore`, {
    method: 'POST',
    headers: authHeader('admin', 'admin-pw-for-media-test'),
    body: form,
  });

  assert.equal(res.status, 500); // sendHumanMediaReply throws on office mismatch, route surfaces it as an error
  const body = await res.json();
  assert.ok(body.error);
});

test('POST /conversations/:contactId/reply-media with no file at all is rejected with 400', async () => {
  const res = await fetch(`${baseUrl}/api/admin/conversations/${encodeURIComponent('+923005551234')}/reply-media?office=Faisalabad`, {
    method: 'POST',
    headers: authHeader('admin', 'admin-pw-for-media-test'),
    body: new FormData(),
  });
  assert.equal(res.status, 400);
});
