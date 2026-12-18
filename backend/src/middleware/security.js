// Security middleware: Helmet headers, rate limiting, error sanitization
const rateLimit = require('express-rate-limit');
const helmet = require('helmet');

// Helmet: Security headers (CSP, X-Frame-Options, MIME sniffing, etc)
const helmetMiddleware = helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      // 'unsafe-inline' is needed for the QR check-in form
      // (routes/publicForms.js buildFormHtml) - it's a plain, self-contained
      // HTML page with its submit handler and conditional-field logic in an
      // inline <script> block (no build step, by design - see that file's
      // header comment), and CSP blocks inline scripts by default regardless
      // of 'unsafe-eval'. Without this, that whole page's JS silently never
      // runs: no success message, no CV data ever reaching the database,
      // yet the /api/cv-submissions endpoint itself works fine when hit
      // directly - the failure is 100% in the browser refusing to execute
      // the form's script, not the backend.
      // https://connect.facebook.net is the Facebook JS SDK itself, loaded by
      // the static whatsapp-connect.html page (frontend/public/) for the
      // WhatsApp Embedded Signup "Connect your existing WhatsApp Business
      // app" QR flow - without this, CSP silently blocks the SDK <script>
      // tag from ever running, same failure shape as the QR form note above.
      scriptSrc: ["'self'", "'unsafe-eval'", "'unsafe-inline'", 'https://connect.facebook.net'],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'https:'],
      // The Facebook SDK (FB.init with xfbml:true) opens a hidden iframe to
      // facebook.com for login/session status, and the login popup itself
      // posts back via window.postMessage - both need these origins allowed.
      connectSrc: ["'self'", 'https://connect.facebook.net', 'https://www.facebook.com', 'https://graph.facebook.com'],
      frameSrc: ["'self'", 'https://www.facebook.com', 'https://staticxx.facebook.com'],
    },
  },
  // Helmet's default ('same-origin') cuts our page off from popups it opens,
  // so the Facebook popup on whatsapp-connect.html could never hand its result
  // back and the QR sign-up always ended in "Cancelled or failed".
  crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
  frameguard: { action: 'deny' },
  noSniff: true,
  xssFilter: true,
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
});

// Rate limiting for login attempts (aggressive)
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 5, // 5 attempts
  message: 'Too many login attempts, please try again later',
  standardHeaders: true, // Return rate limit info in headers
  legacyHeaders: false,
  skip: (req) => {
    // Only limit /api/admin/login equivalents (Basic Auth header)
    return !req.headers.authorization || !req.path.includes('/api/');
  },
});

// Basic Auth username (if any) - lets the API limiter count each dashboard
// login separately, so a whole office behind one NAT/proxy IP doesn't share
// a single 500/min budget (one HR user's polling alone is ~120/min).
function basicAuthUsername(req) {
  const [scheme, encoded] = (req.headers.authorization || '').split(' ');
  if (scheme !== 'Basic' || !encoded) return null;
  const decoded = Buffer.from(encoded, 'base64').toString('utf8');
  const sep = decoded.indexOf(':');
  return sep === -1 ? decoded : decoded.slice(0, sep);
}

// Rate limiting for API calls (moderate, per IP + login)
const apiLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 500, // 500 requests per minute per IP (per login, when authenticated)
  message: 'Too many requests, please try again later',
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => {
    const user = basicAuthUsername(req);
    return user ? `${req.ip}|${user}` : req.ip;
  },
  skip: (req) => {
    // req.path is relative to the '/api/' mount, so match on originalUrl.
    // Health checks and Meta's webhook are never throttled - Meta's
    // deliveries are signature-verified, and a 429 there drops bot replies.
    const url = req.originalUrl || '';
    return url === '/api/health' || url.startsWith('/api/health?') || url === '/api/webhook' || url.startsWith('/api/webhook/') || url.startsWith('/api/webhook?');
  },
});

// Rate limiting for high-impact endpoints (strict)
const strictLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 10, // 10 requests per minute
  message: 'Too many requests for this operation, please try again later',
  standardHeaders: true,
  legacyHeaders: false,
});

// Sanitize error responses to prevent information disclosure
function errorSanitizer(err, req, res, next) {
  // Never expose stack traces, internal paths, or sensitive details
  const statusCode = err.statusCode || err.status || 500;

  // Log full error internally (includes stack, but only in server logs)
  if (statusCode >= 500) {
    console.error(`[ERROR] ${req.method} ${req.path}:`, {
      message: err.message,
      stack: err.stack,
      url: req.url,
      timestamp: new Date().toISOString(),
    });
  }

  // Return safe error to client
  const response = {
    error: err.message || 'Internal server error',
  };

  // Only include validation errors (not stack traces or internals)
  if (statusCode === 400 && err.details) {
    response.details = err.details; // From express-validator
  }

  res.status(statusCode).json(response);
}

module.exports = {
  helmetMiddleware,
  loginLimiter,
  apiLimiter,
  strictLimiter,
  errorSanitizer,
};
