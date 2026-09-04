// Covers resolveMediaForInboxLog (flowEngine.js): attachments sent to the bot
// (images, documents, links) should show up as real, viewable content in the
// Conversations inbox instead of a "[image attachment]" placeholder - and
// critically, this must be a purely best-effort, isolated addition that can
// never break message handling even if the download/save fails, since it
// runs completely separately from the existing, already-working CV upload
// path in collectApplyField.
//
// Stored via mediaStore (our own DB), not Google Drive - see
// services/mediaStore.js for why.

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-media-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;
process.env.GROQ_API_KEY = '';

const { db } = require('../src/db');
const whatsapp = require('../src/services/whatsapp');
const metaMessaging = require('../src/services/metaMessaging');
const googleSheets = require('../src/services/googleSheets');
const llm = require('../src/services/llm');
const mediaStore = require('../src/services/mediaStore');
const conversationsAdmin = require('../src/services/conversationsAdmin');
const { handleIncomingMessage } = require('../src/conversation/flowEngine');

whatsapp.sendText = async () => ({ messages: [{ id: 'mock' }] });
whatsapp.sendInteractiveButtons = async () => ({ messages: [{ id: 'mock' }] });
whatsapp.sendInteractiveList = async () => ({ messages: [{ id: 'mock' }] });
whatsapp.downloadMedia = async () => ({ buffer: Buffer.from('fake-image-bytes'), mimeType: 'image/jpeg' });
metaMessaging.sendText = async () => ({ message_id: 'mock' });
metaMessaging.downloadAttachment = async () => ({ buffer: Buffer.from('fake-image-bytes'), mimeType: 'image/jpeg' });
googleSheets.upsertLeadRow = async () => ({ rowNumber: 1, updated: false });
llm.answerFromKnowledgeBase = async () => 'NOT_RELEVANT';
llm.classifyTone = async () => ({ abusive: false });

for (const city of ['Faisalabad', 'Lahore', 'Islamabad']) {
  db.prepare('UPDATE offices SET phone_number_id = ?, access_token = ?, chat_password = ? WHERE city = ?').run(
    `pnid-${city}`,
    `token-${city}`,
    `${city}-secret`,
    city
  );
}

test.after(() => {
  try {
    fs.unlinkSync(tmpDbPath);
    fs.unlinkSync(`${tmpDbPath}-wal`);
    fs.unlinkSync(`${tmpDbPath}-shm`);
  } catch {
    /* best effort cleanup */
  }
});

test('an image sent outside the apply flow is logged as a real, viewable media link, not a placeholder', async () => {
  whatsapp.downloadMedia = async () => ({ buffer: Buffer.from('fake-image-bytes'), mimeType: 'image/jpeg' });

  const from = '923005556666';
  await handleIncomingMessage({ channel: 'whatsapp', officeCity: 'Faisalabad', from, text: null, media: { type: 'image', id: 'wamid.abc', filename: null } });

  const thread = conversationsAdmin.getThread('+923005556666', 'Faisalabad');
  const inbound = thread.find((m) => m.direction === 'in');
  assert.ok(inbound);
  assert.match(inbound.message, /^\/api\/media\/[0-9a-f]{32}\?type=image/);
  assert.ok(!inbound.message.includes('[image attachment]'));

  // The bytes are really retrievable from our own store, not just a URL shape.
  const id = inbound.message.match(/\/api\/media\/([0-9a-f]{32})/)[1];
  const stored = mediaStore.getMedia(id);
  assert.equal(Buffer.from(stored.data).toString(), 'fake-image-bytes');
  assert.equal(stored.mimeType, 'image/jpeg');
});

test('a document attachment is logged as a real media link with type=document', async () => {
  whatsapp.downloadMedia = async () => ({ buffer: Buffer.from('fake-pdf-bytes'), mimeType: 'application/pdf' });

  const from = '923005557777';
  await handleIncomingMessage({
    channel: 'whatsapp',
    officeCity: 'Faisalabad',
    from,
    text: null,
    media: { type: 'document', id: 'wamid.doc', filename: 'resume.pdf' },
  });

  const thread = conversationsAdmin.getThread('+923005557777', 'Faisalabad');
  const inbound = thread.find((m) => m.direction === 'in');
  assert.match(inbound.message, /^\/api\/media\/[0-9a-f]{32}\?type=document&name=resume\.pdf/);
});

test('if the download fails, the message is still logged safely with the old placeholder - the bot does not crash', async () => {
  whatsapp.downloadMedia = async () => {
    throw new Error('Simulated download failure');
  };

  const from = '923005558888';
  const result = await handleIncomingMessage({
    channel: 'whatsapp',
    officeCity: 'Faisalabad',
    from,
    text: null,
    media: { type: 'image', id: 'wamid.fail', filename: null },
  });

  assert.ok(result); // handleIncomingMessage completed without throwing
  const thread = conversationsAdmin.getThread('+923005558888', 'Faisalabad');
  const inbound = thread.find((m) => m.direction === 'in');
  assert.equal(inbound.message, '[image attachment]');
});

// A minimal valid 16-bit PCM WAV (0.2s silence) - stands in for whatever
// Meta hands us for a voice note download; what matters is it's real,
// ffmpeg-readable audio so transcoding to MP3 is a genuine conversion.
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

test('a voice note (audio) sent to the bot is stored as MP3 for the dashboard, not the original Ogg/Opus - Chrome plays MP3 back reliably', async () => {
  whatsapp.downloadMedia = async () => ({ buffer: buildSilentWav(), mimeType: 'audio/ogg; codecs=opus' });

  const from = '923005550001';
  await handleIncomingMessage({
    channel: 'whatsapp',
    officeCity: 'Faisalabad',
    from,
    text: null,
    media: { type: 'audio', id: 'wamid.voice', filename: null },
  });

  const thread = conversationsAdmin.getThread('+923005550001', 'Faisalabad');
  const inbound = thread.find((m) => m.direction === 'in');
  assert.match(inbound.message, /^\/api\/media\/[0-9a-f]{32}\?type=audio/);

  const id = inbound.message.match(/\/api\/media\/([0-9a-f]{32})/)[1];
  const stored = mediaStore.getMedia(id);
  assert.equal(stored.mimeType, 'audio/mpeg');
  assert.equal(Buffer.from(stored.data)[0], 0xff); // a real MP3 frame sync byte, not the original Ogg bytes
});

test('plain text messages (including ones containing links) are logged completely unchanged', async () => {
  whatsapp.downloadMedia = async () => ({ buffer: Buffer.from('fake-image-bytes'), mimeType: 'image/jpeg' });

  const from = '923005559999';
  await handleIncomingMessage({
    channel: 'whatsapp',
    officeCity: 'Faisalabad',
    from,
    text: 'Here is my portfolio: https://example.com/my-portfolio',
    media: null,
  });

  const thread = conversationsAdmin.getThread('+923005559999', 'Faisalabad');
  const inbound = thread.find((m) => m.direction === 'in');
  assert.equal(inbound.message, 'Here is my portfolio: https://example.com/my-portfolio');
});
