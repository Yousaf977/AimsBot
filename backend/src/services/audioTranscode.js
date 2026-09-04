const { spawn } = require('child_process');
const ffmpegPath = require('ffmpeg-static');

// WhatsApp's Cloud API only accepts audio in these container/codec
// combinations (per Meta's media upload error #100) - anything else (most
// notably audio/webm, which is what browsers actually produce when
// recording a voice note via MediaRecorder) must be transcoded first.
const WHATSAPP_AUDIO_MIME_TYPES = new Set([
  'audio/aac',
  'audio/mp4',
  'audio/mpeg',
  'audio/amr',
  'audio/ogg',
  'audio/opus',
]);

function isWhatsAppCompatibleAudio(mimeType) {
  const base = (mimeType || '').split(';')[0].trim().toLowerCase();
  return WHATSAPP_AUDIO_MIME_TYPES.has(base);
}

// Converts any ffmpeg-readable audio buffer (webm/opus from a browser
// MediaRecorder, in practice) into an Ogg Opus file - the format real
// WhatsApp clients themselves use for voice notes, so it's guaranteed
// accepted. Runs entirely via stdin/stdout piping, no temp files needed.
function transcodeToOggOpus(buffer) {
  return new Promise((resolve, reject) => {
    const ffmpeg = spawn(ffmpegPath, [
      '-i', 'pipe:0',
      '-vn',
      '-c:a', 'libopus',
      '-f', 'ogg',
      'pipe:1',
    ]);

    const chunks = [];
    let stderr = '';
    ffmpeg.stdout.on('data', (chunk) => chunks.push(chunk));
    ffmpeg.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    ffmpeg.on('error', (err) => reject(new Error(`Failed to launch ffmpeg: ${err.message}`)));
    ffmpeg.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(chunks));
      else reject(new Error(`Audio conversion failed (ffmpeg exit ${code}): ${stderr.slice(-500)}`));
    });

    ffmpeg.stdin.on('error', () => {
      /* EPIPE if ffmpeg exits before stdin finishes writing - the 'close'
         handler above still fires and reports the real failure reason. */
    });
    ffmpeg.stdin.end(buffer);
  });
}

// Converts any ffmpeg-readable audio into MP3 - used purely for the
// dashboard's OWN preview copy (never sent to WhatsApp), because Chrome's
// <audio> element has a long-standing weak spot playing back Opus-in-Ogg
// reliably (duration/seek often break even on structurally valid files -
// confirmed valid via `ffmpeg -i` probing real recordings during testing),
// while MP3 has universal, rock-solid <audio> support everywhere.
function transcodeToMp3(buffer) {
  return new Promise((resolve, reject) => {
    const ffmpeg = spawn(ffmpegPath, [
      '-i', 'pipe:0',
      '-vn',
      '-c:a', 'libmp3lame',
      '-id3v2_version', '0', // no ID3 tag needed for a playback-only dashboard copy - file starts directly with real MP3 frame data
      '-write_xing', '0',
      '-f', 'mp3',
      'pipe:1',
    ]);

    const chunks = [];
    let stderr = '';
    ffmpeg.stdout.on('data', (chunk) => chunks.push(chunk));
    ffmpeg.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    ffmpeg.on('error', (err) => reject(new Error(`Failed to launch ffmpeg: ${err.message}`)));
    ffmpeg.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(chunks));
      else reject(new Error(`Audio conversion failed (ffmpeg exit ${code}): ${stderr.slice(-500)}`));
    });

    ffmpeg.stdin.on('error', () => {
      /* EPIPE if ffmpeg exits before stdin finishes writing - the 'close'
         handler above still fires and reports the real failure reason. */
    });
    ffmpeg.stdin.end(buffer);
  });
}

module.exports = { isWhatsAppCompatibleAudio, transcodeToOggOpus, transcodeToMp3 };
