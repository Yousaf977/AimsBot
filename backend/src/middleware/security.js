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
      scriptSrc: ["'self'", "'unsafe-eval'", "'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'https:'],
    },
  },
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

// Rate limiting for API calls (moderate, per IP)
const apiLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 500, // 500 requests per minute per IP
  message: 'Too many requests, please try again later',
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => {
    // Skip rate limiting for health checks
    return req.path === '/api/health';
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
