require('dotenv').config();
const path = require('path');
const http = require('http');
const express = require('express');
const cors = require('cors');
const morgan = require('morgan');

require('./db'); // boots + seeds the SQLite DB as a side effect

const webhookRouter = require('./routes/webhook');
const adminRouter = require('./routes/admin');
const googleOAuthPublicRouter = require('./routes/googleOAuthPublic');
const mediaRouter = require('./routes/media');
const tardySyncRouter = require('./routes/tardySync');
const voiceCallsRouter = require('./routes/voiceCalls');
const publicFormsRouter = require('./routes/publicForms');
const callSignaling = require('./services/callSignaling');
const { adminAuth } = require('./routes/adminAuth');
const { helmetMiddleware, apiLimiter } = require('./middleware/security');
const { errorSanitizer } = require('./middleware/security');

const app = express();
const PORT = process.env.PORT || 3000;

// Security middleware (Helmet + CORS)
app.use(helmetMiddleware);
app.use(cors());

// Logging
app.use(morgan('dev'));

// Rate limiting on all API requests
app.use('/api/', apiLimiter);
// The `verify` hook stashes the raw request bytes on req.rawBody - needed by
// routes/webhook.js to check Meta's X-Hub-Signature-256 HMAC, which can only
// be computed over the exact bytes Meta sent, not the re-serialized parsed
// JSON (whitespace/key-order differences would break the signature).
// 25mb (up from 5mb): the browser-side Tardy Points sync (see
// routes/admin.js POST /tardy/sync-from-file, frontend/src/localZkbioSync.js)
// can legitimately push a full month's worth of daily records for every
// employee at an office in one request - a few hundred employees x ~30 days
// is easily a few MB of JSON, and 5mb left too little headroom.
app.use(express.json({ limit: '25mb', verify: (req, res, buf) => { req.rawBody = buf; } }));

// Meta's webhook is intentionally NOT behind admin basic auth (Meta calls it
// directly, no login involved) - instead, routes/webhook.js verifies the
// X-Hub-Signature-256 header proves the request genuinely came from Meta.
app.use('/api/webhook', webhookRouter);

// Google's OAuth redirect lands the browser here directly (no Basic Auth
// header on that navigation), so this one small route is intentionally
// public - see routes/googleOAuthPublic.js for the state-nonce check that
// stands in for a session check.
app.use('/api/google-oauth', googleOAuthPublicRouter);

// Chat media previews (Conversations inbox) - public for the same reason as
// the webhook above: a plain <img> tag can't carry our Basic Auth header, so
// this relies on an unguessable id instead of a login (see routes/media.js).
app.use('/api/media', mediaRouter);

app.use('/api/admin', adminAuth, adminRouter);

// Tardy Points Policy module - the per-office local sync agent pushes here
// directly, authenticated with that office's own tardy_sync_api_key (see
// routes/tardySync.js), never via adminAuth/an HR login.
app.use('/api/tardy-sync', tardySyncRouter);
app.use('/api/voice-calls', voiceCallsRouter);

app.get('/api/health', (req, res) => res.json({ ok: true, service: 'aimsbot-backend' }));

// The walk-in candidate check-in form (GET /apply + POST /api/cv-submissions)
// - entirely public, no adminAuth, and deliberately mounted BEFORE the SPA
// catch-all below so /apply is never swallowed by the React app's routing
// (a candidate scanning the office QR code must only ever see this plain
// form, never any hint of the login/dashboard).
app.use(publicFormsRouter);

// Serve the built React admin dashboard in production, if present.
const frontendDist = path.join(__dirname, '..', '..', 'frontend', 'dist');
app.use(express.static(frontendDist));
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  res.sendFile(path.join(frontendDist, 'index.html'), (err) => {
    if (err) next();
  });
});

// Global error handler (must be last)
app.use(errorSanitizer);

// A raw http.Server (rather than app.listen directly) so the WebSocket
// upgrade for /ws/calls (see services/callSignaling.js) can share this same
// port instead of needing a second listener.
const server = http.createServer(app);
server.on('upgrade', (req, socket, head) => callSignaling.handleUpgrade(req, socket, head));

server.listen(PORT, () => {
  console.log(`AIMS Bot backend listening on http://localhost:${PORT}`);
});
