// services/audioTranscode.js: converts whatever a browser's MediaRecorder
// produces (audio/webm in practice) into Ogg Opus, the format WhatsApp
// itself uses for voice notes and the only reliably-accepted option for a
// browser-originated recording (see Meta's error #100 media-type list).
// Uses a REAL ffmpeg subprocess (via ffmpeg-static) - not mocked - to prove
// the actual transcode pipeline works, not just that a function was called.

const test = require('node:test');
const assert = require('node:assert/strict');
const { isWhatsAppCompatibleAudio, transcodeToOggOpus, transcodeToMp3 } = require('../src/services/audioTranscode');

// A minimal, valid 16-bit PCM WAV file (0.2s of silence at 8kHz mono) -
// ffmpeg can read this natively with no external test fixture needed, and
// it's a completely different container from the real target (Ogg), so a
// successful conversion proves ffmpeg is actually doing real transcoding
// work, not just echoing bytes back.
function buildSilentWav() {
  const sampleRate = 8000;
  const numSamples = sampleRate / 5; // 0.2s
  const dataSize = numSamples * 2; // 16-bit mono
  const buffer = Buffer.alloc(44 + dataSize);

  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16); // PCM chunk size
  buffer.writeUInt16LE(1, 20); // PCM format
  buffer.writeUInt16LE(1, 22); // mono
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buffer.writeUInt16LE(2, 32); // block align
  buffer.writeUInt16LE(16, 34); // bits per sample
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);
  // silent PCM data (all zeros) is already the default from Buffer.alloc

  return buffer;
}

test('isWhatsAppCompatibleAudio recognizes WhatsApp-accepted types and rejects browser-recorded webm', () => {
  assert.equal(isWhatsAppCompatibleAudio('audio/ogg'), true);
  assert.equal(isWhatsAppCompatibleAudio('audio/ogg; codecs=opus'), true); // strips params before matching
  assert.equal(isWhatsAppCompatibleAudio('audio/opus'), true);
  assert.equal(isWhatsAppCompatibleAudio('audio/mpeg'), true);
  assert.equal(isWhatsAppCompatibleAudio('audio/webm'), false);
  assert.equal(isWhatsAppCompatibleAudio('audio/webm;codecs=opus'), false);
  assert.equal(isWhatsAppCompatibleAudio(''), false);
  assert.equal(isWhatsAppCompatibleAudio(undefined), false);
});

test('transcodeToOggOpus really converts a non-Ogg input into a valid Ogg file via ffmpeg', async () => {
  const wav = buildSilentWav();
  const ogg = await transcodeToOggOpus(wav);

  assert.ok(ogg.length > 0);
  // Every Ogg file begins with the 4-byte "OggS" capture pattern - checking
  // this (rather than just "no error was thrown") proves real container
  // transcoding happened, not just a pass-through of the input bytes.
  assert.equal(ogg.subarray(0, 4).toString('ascii'), 'OggS');
});

test('transcodeToOggOpus rejects garbage input with a clear error instead of hanging', async () => {
  await assert.rejects(() => transcodeToOggOpus(Buffer.from('this is not an audio file at all')), /conversion failed/);
});

test('transcodeToMp3 really converts audio into a valid MP3 - used for the dashboard\'s own playback copy', async () => {
  const wav = buildSilentWav();
  const mp3 = await transcodeToMp3(wav);

  assert.ok(mp3.length > 0);
  // MP3 frames begin with an 0xFF sync byte (the first 11 bits are all 1s) -
  // checking this proves real encoding happened, not a pass-through of WAV bytes.
  assert.equal(mp3[0], 0xff);
});

test('transcodeToMp3 also converts a real Ogg Opus file (e.g. a downloaded WhatsApp voice note) into MP3', async () => {
  const ogg = await transcodeToOggOpus(buildSilentWav());
  const mp3 = await transcodeToMp3(ogg);
  assert.equal(mp3[0], 0xff);
});

test('transcodeToMp3 rejects garbage input with a clear error instead of hanging', async () => {
  await assert.rejects(() => transcodeToMp3(Buffer.from('not audio')), /conversion failed/);
});
