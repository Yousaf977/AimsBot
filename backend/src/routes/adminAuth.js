const hrUsers = require('../services/hrUsers');
const adminUsers = require('../services/adminUsers');

// Basic Auth has no concept of "too many attempts" on its own, and this
// endpoint is reachable from the public internet (the same ngrok tunnel that
// exposes the webhook also exposes the whole /api/admin surface) - without
// this, a script could try passwords as fast as the network allows. Tracks
// failed attempts per (source IP, username) in a bounded in-memory map (fine
// for a single-process deployment like this one - not meant to survive a
// restart or scale across multiple instances). A successful login clears the
// count. Keyed by username too so one HR user's typos can never lock out the
// rest of an office sharing the same NAT/proxy IP.
const MAX_FAILURES = 10;
const WINDOW_MS = 15 * 60 * 1000;
const MAX_TRACKED_IPS = 5000;
const failuresByIp = new Map(); // `${ip}|${username}` -> { count, firstFailureAt }

function lockoutKey(ip, username) {
  return `${ip}|${username}`;
}

function isLockedOut(ip) {
  const entry = failuresByIp.get(ip);
  if (!entry) return false;
  if (Date.now() - entry.firstFailureAt > WINDOW_MS) {
    failuresByIp.delete(ip);
    return false;
  }
  return entry.count >= MAX_FAILURES;
}

function recordFailure(ip) {
  const entry = failuresByIp.get(ip);
  if (!entry || Date.now() - entry.firstFailureAt > WINDOW_MS) {
    failuresByIp.set(ip, { count: 1, firstFailureAt: Date.now() });
  } else {
    entry.count += 1;
  }
  if (failuresByIp.size > MAX_TRACKED_IPS) {
    const oldestKey = failuresByIp.keys().next().value;
    failuresByIp.delete(oldestKey);
  }
}

function clearFailures(ip) {
  failuresByIp.delete(ip);
}

// Same HTTP Basic Auth transport as before (unchanged for the existing
// admin account - matches the spec's "keep it simple" instruction there).
// Three tiers are checked in order: the single root admin (env vars, full
// unrestricted access), hr_users (office-scoped, HR-facing tabs only), and
// admin_users (custom, per-section + per-office granular permissions - see
// services/adminUsers.js). Each attaches whatever downstream routes need to
// req.adminRole / req.adminOffice(s) / req.adminPermissions / req.adminCanReply.
function adminAuth(req, res, next) {
  const adminUser = process.env.ADMIN_USERNAME || 'admin';
  const adminPass = process.env.ADMIN_PASSWORD || 'change-this-password';

  const header = req.headers.authorization || '';
  const [scheme, encoded] = header.split(' ');

  if (scheme === 'Basic' && encoded) {
    // Split on the FIRST ':' only - a password may itself contain ':'.
    const decoded = Buffer.from(encoded, 'base64').toString('utf8');
    const sep = decoded.indexOf(':');
    const reqUser = sep === -1 ? decoded : decoded.slice(0, sep);
    const reqPass = sep === -1 ? '' : decoded.slice(sep + 1);
    const failureKey = lockoutKey(req.ip, reqUser);

    if (isLockedOut(failureKey)) {
      return res.status(429).json({ error: 'Too many failed login attempts. Try again later.' });
    }

    if (reqUser === adminUser && reqPass === adminPass) {
      clearFailures(failureKey);
      req.adminRole = 'admin';
      req.adminOffice = null;
      return next();
    }

    const hrUser = hrUsers.verifyCredentials(reqUser, reqPass);
    if (hrUser) {
      clearFailures(failureKey);
      req.adminRole = 'office';
      req.adminOffice = hrUser.office;
      req.adminUsername = hrUser.username;
      req.adminHistoryCutoff = hrUser.historyCutoff;
      // null = unrestricted (full access, the historical default) - an
      // array explicitly limits this account to exactly those sections, set
      // via Assign Roles' "Edit Access" on an HR login (see requireSection).
      req.adminPermissions = hrUser.permissions;
      return next();
    }

    const restrictedAdmin = adminUsers.verifyCredentials(reqUser, reqPass);
    if (restrictedAdmin) {
      clearFailures(failureKey);
      req.adminRole = 'restricted_admin';
      req.adminPermissions = restrictedAdmin.permissions;
      req.adminOffices = restrictedAdmin.offices;
      req.adminCanReply = restrictedAdmin.canReply;
      req.adminCanManageHr = restrictedAdmin.canManageHr;
      req.adminHistoryCutoff = restrictedAdmin.historyCutoff;
      req.adminUsername = restrictedAdmin.username;
      return next();
    }

    // Only a real (wrong) credential attempt counts - a request with no
    // Authorization header at all (e.g. a tab still polling after logout)
    // is not a guess and must not feed the lockout.
    recordFailure(failureKey);
  }

  res.set('WWW-Authenticate', 'Basic realm="Aims Bot Admin"');
  return res.status(401).json({ error: 'Authentication required.' });
}

// Blocks everyone except the true root admin - used for routes that must
// NEVER be grantable to a restricted_admin account, most importantly the
// Assign Roles routes themselves (creating/editing any account's
// permissions) - letting a restricted account manage roles would let it
// escalate its own access, so this stays hardcoded to the root account only,
// not part of the permissions system at all.
function requireAdmin(req, res, next) {
  if (req.adminRole !== 'admin') {
    return res.status(403).json({ error: 'Admin access required.' });
  }
  next();
}

// For routes HR (office-role) accounts have always been able to reach
// (Conversations/Leads/Interviews) - the root admin always bypasses this
// unconditionally. An HR account also bypasses it UNLESS its permissions
// have been explicitly narrowed via Assign Roles' "Edit Access" (see
// services/hrUsers.js updatePermissions) - req.adminPermissions is null for
// every HR account that's never had this set, meaning unrestricted/full
// access, matching the behavior every HR login has always had. A
// restricted_admin account needs `section` in its granted permissions.
//
// `section` may also be an array of sections - passes if the account has
// ANY one of them. This exists for routes reused by two frontend
// surfaces gated on two different sections (e.g. /tardy/sync-health is
// read by both the Tardy Points tab, gated on 'tardy', and the separate
// Tardy Sync Agents settings page, gated on 'tardySync' - see App.jsx) -
// a restricted_admin granted only the narrower one must not get a 403 on
// data the broader one has always been allowed to read.
// Admin Settings sections (see frontend App.jsx ADMIN_SETTINGS_KEYS) - never
// HR-facing, so an unrestricted (null-permissions) HR login must not pass
// requireSection for them just because it's "unrestricted".
const ADMIN_ONLY_SECTIONS = ['meta', 'social', 'webhook', 'google', 'company', 'templates', 'learning', 'hr', 'tardySync', 'teamsSync'];

function requireSection(section) {
  const sections = Array.isArray(section) ? section : [section];
  return (req, res, next) => {
    if (req.adminRole === 'admin') return next();
    if (req.adminRole === 'office') {
      if (req.adminPermissions === null || req.adminPermissions === undefined) {
        if (sections.some((s) => !ADMIN_ONLY_SECTIONS.includes(s))) return next();
        return res.status(403).json({ error: 'You do not have access to this section.' });
      }
      if (sections.some((s) => req.adminPermissions.includes(s))) return next();
      return res.status(403).json({ error: 'You do not have access to this section.' });
    }
    if (req.adminRole === 'restricted_admin' && sections.some((s) => req.adminPermissions.includes(s))) return next();
    return res.status(403).json({ error: 'You do not have access to this section.' });
  };
}

// For routes that were previously admin-only (HR/office accounts never had
// access, and still never do - only the root admin or a restricted_admin
// account explicitly granted `section` can pass).
function requireAdminSection(section) {
  return (req, res, next) => {
    if (req.adminRole === 'admin') return next();
    if (req.adminRole === 'restricted_admin' && req.adminPermissions.includes(section)) return next();
    return res.status(403).json({ error: 'You do not have access to this section.' });
  };
}

// Blocks a view-only restricted_admin account (canReply: false) from any
// route that sends a message, takes over a chat, or touches calling - the
// root admin and HR (office) accounts are never affected by this at all.
function requireReplyAllowed(req, res, next) {
  if (req.adminRole === 'restricted_admin' && !req.adminCanReply) {
    return res.status(403).json({ error: 'This account has view-only access to conversations.' });
  }
  next();
}

// Lets a restricted_admin account explicitly granted canManageHr create/
// list/delete HR (office) logins - but the FINE-grained check (which office,
// which specific accounts it's actually allowed to touch) happens inside
// each route handler in admin.js, since that depends on the request body or
// the target row, not just the role. This is deliberately separate from
// requireAdmin's admin_users management, which stays 100% root-only forever
// - HR accounts are always the lowest-privilege tier (locked to one office,
// no permissions of their own), so delegating THEIR management can't be
// used to escalate anything, unlike delegating admin_users management would.
function requireHrManageAccess(req, res, next) {
  if (req.adminRole === 'admin') return next();
  if (req.adminRole === 'restricted_admin' && req.adminCanManageHr) return next();
  return res.status(403).json({ error: 'You do not have access to manage HR accounts.' });
}

module.exports = {
  adminAuth,
  requireAdmin,
  requireSection,
  requireAdminSection,
  requireReplyAllowed,
  requireHrManageAccess,
};
