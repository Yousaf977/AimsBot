// Every business rule in this app (3 PM shift start, Sunday/first-Saturday
// office-closed days, "today" for the interview calendar, etc. - see
// utils/dates.js, conversation/flowEngine.js) is written in plain
// new Date()/.getHours()/.getDay()/.getDate() terms, assuming Pakistan wall-
// clock time - correct on a developer's own PC, but a VPS almost always
// runs its system clock in UTC. Without this, a candidate messaging at (say)
// 7:30 PM Pakistan time - clearly after the 3 PM shift start - would get
// read as 2:30 PM (still before 3 PM) on a UTC server and wrongly booked for
// TODAY instead of tomorrow; the same mismatch pushes some interview_date
// values ~5 hours across a UTC/PKT day boundary, which is what produced this
// app's actual observed bug: extra interviews (and even a Sunday) appearing
// on the wrong day of the Scheduled Interviews calendar. Setting this here,
// as the very first thing the process does before any other module can
// construct a Date, makes every plain Date call in the whole backend behave
// as if the server's own clock were already in Pakistan - so no other file
// needs converting, and no stored timestamp gets corrupted by a partial fix.
process.env.TZ = 'Asia/Karachi';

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

// Behind ngrok / a local reverse proxy every request reaches Node from
// loopback, so without this req.ip is the same for every user (and Meta),
// and the rate limiter + login lockout would treat them all as one client.
// 'loopback' only trusts X-Forwarded-For when the direct peer is local, so
// a remote client can't spoof its IP. Override with TRUST_PROXY (e.g. "1"
// for one hop of a non-local proxy) if deployed differently.
function parseTrustProxy(value) {
  if (value === undefined || value === '') return 'loopback';
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (/^\d+$/.test(value)) return Number(value);
  return value; // e.g. "loopback, 10.0.0.0/8"
}
app.set('trust proxy', parseTrustProxy(process.env.TRUST_PROXY));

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

// Every admin API response - most importantly the Leads/Scheduled
// Interviews 5-second polls (LeadsViewer.jsx, InterviewScheduler.jsx) -
// must never be served from the browser's HTTP cache. Express's default
// weak ETag alone isn't enough of a guarantee: on a real network (unlike
// localhost) a browser can still reuse a cached response heuristically
// with no explicit Cache-Control present, which looks exactly like a
// just-saved interview outcome "getting erased" a few seconds later, even
// though the database was updated correctly the whole time.
app.use('/api/admin', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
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

// Serve the built React admin dashboard in production, if present. The
// hashed asset files (assets/index-<hash>.js/css) can be cached forever -
// their URL itself changes whenever the content does, via express.static's
// own default. index.html is the one file that must NEVER be cached by the
// browser even briefly: it's what names which hashed bundle to load, so a
// stale cached copy of it would keep pointing at an old, already-replaced
// bundle after every future deploy - explicit no-store here removes any
// doubt, on top of (not instead of) express.static's default revalidation.
const frontendDist = path.join(__dirname, '..', '..', 'frontend', 'dist');
// index: false - without this, express.static serves its own cached copy of
// index.html directly for any directory-style request (including '/') and
// the no-store override below never even runs; disabling its auto-index
// forces every such request through the catch-all instead, where it's
// re-sent explicitly with the correct header every time. Hashed asset files
// (assets/*.js, *.css) are unaffected - they're requested by their exact
// filename, not as a directory index, so express.static still serves those
// directly and can still cache them as aggressively as it likes.
app.use(express.static(frontendDist, { index: false }));
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  res.set('Cache-Control', 'no-store');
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

// Microsoft Teams attendance sync (see services/teamsSync.js) - the whole
// point per explicit instruction is that nobody has to "log in" or click
// anything for it to keep working, so this polls in the background on its
// own, independent of the dashboard being open. No-ops entirely (every
// tick) until an admin has actually saved Tenant/Client id + secret AND
// switched it on in Admin Settings -> Teams Attendance Sync - completely
// inert on every install that never sets this up, same as tardySync's own
// per-office key being unset just means that office's sync never runs.
const TEAMS_SYNC_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes
setInterval(() => {
  const graphAuth = require('./services/graphAuth');
  if (!graphAuth.isConfigured() || !graphAuth.getConfig().enabled) return;
  const teamsSync = require('./services/teamsSync');
  teamsSync.runSync().catch((err) => console.error('[teamsSync] background sync failed:', err.message));
}, TEAMS_SYNC_INTERVAL_MS);
