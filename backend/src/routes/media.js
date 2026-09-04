const express = require('express');
const mediaStore = require('../services/mediaStore');

const router = express.Router();

// Media here can come from a candidate's own WhatsApp/Messenger/Instagram
// attachment or upload - its declared mime type is NOT something we control
// or fully trust. Serving it `inline` with that mime type verbatim would let
// a malicious "document" (an .html file, or an SVG with an embedded
// <script>) render and execute as if it were OUR OWN origin when opened from
// the dashboard's "View attachment" link - and since the dashboard's login
// credentials live in sessionStorage (see frontend/src/api.js), that's a
// direct path to stealing an HR/admin login, not just a cosmetic bug.
//
// Only mime types that are genuinely safe to render inline (can't carry
// executable script in a way a bare navigation would run) are allow-listed;
// everything else - PDFs included, since PDF.js/embedded PDF JS is not worth
// the risk here - is forced to download instead of render.
const INLINE_SAFE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'audio/mpeg',
  'audio/mp4',
  'audio/aac',
  'audio/amr',
  'audio/ogg',
  'audio/opus',
]);

// Deliberately public (mounted before adminAuth in server.js) - a plain
// <img src="..."> tag in the dashboard can't attach the Basic Auth header
// apiFetch() uses for JSON calls, so this relies on the id itself being an
// unguessable random token (see mediaStore.saveMedia) rather than a login,
// the same trust model already accepted for Google Drive "anyone with the
// link" preview URLs this replaces.
router.get('/:id', (req, res) => {
  const media = mediaStore.getMedia(req.params.id);
  if (!media) return res.status(404).send('Not found');

  const data = Buffer.from(media.data);
  const safeFilename = (media.filename || 'file').replace(/"/g, '');
  const isInlineSafe = INLINE_SAFE_MIME_TYPES.has(media.mimeType);
  const disposition = `${isInlineSafe ? 'inline' : 'attachment'}; filename="${safeFilename}"`;

  // <audio>/<video> elements request media with a Range header to probe
  // duration and support seeking before playing anything - without
  // Accept-Ranges/206 support here, Chrome in particular will often refuse
  // to play the file at all or report a duration of 0:00 even though the
  // full file downloaded fine.
  res.set('Accept-Ranges', 'bytes');
  // Never trust the declared mime type enough to let the browser guess/sniff
  // its way into treating a forced-download file as something renderable.
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Content-Type', isInlineSafe ? media.mimeType : 'application/octet-stream');
  res.set('Content-Disposition', disposition);

  const range = req.headers.range;
  if (!range) {
    res.set('Content-Length', data.length);
    return res.send(data);
  }

  const match = /bytes=(\d*)-(\d*)/.exec(range);
  const start = match && match[1] ? parseInt(match[1], 10) : 0;
  const end = match && match[2] ? parseInt(match[2], 10) : data.length - 1;
  if (Number.isNaN(start) || Number.isNaN(end) || start > end || end >= data.length) {
    res.set('Content-Range', `bytes */${data.length}`);
    return res.status(416).end();
  }

  res.status(206);
  res.set('Content-Range', `bytes ${start}-${end}/${data.length}`);
  res.set('Content-Length', end - start + 1);
  res.send(data.subarray(start, end + 1));
});

module.exports = router;
