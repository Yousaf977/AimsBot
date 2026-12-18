const express = require('express');
const multer = require('multer');
const { db, getConfig, setConfig } = require('../db');
const whatsapp = require('../services/whatsapp');
const whatsappConnect = require('../services/whatsappConnect');
const metaMessaging = require('../services/metaMessaging');
const googleSheets = require('../services/googleSheets');
const googleDrive = require('../services/googleDrive');
const { isConfigured: isGoogleConfigured } = require('../services/googleAuth');
const googleOAuth = require('../services/googleOAuth');
const companyInfo = require('../services/companyInfo');
const messages = require('../conversation/messages');
const messageTemplates = require('../services/messageTemplates');
const leadsService = require('../services/leads');
const learning = require('../services/learning');
const conversationsAdmin = require('../services/conversationsAdmin');
const callsAdmin = require('../services/callsAdmin');
const callSignaling = require('../services/callSignaling');
const tardyService = require('../services/tardyService');
const tardyPolicy = require('../services/tardyPolicy');
const teamsSync = require('../services/teamsSync');
const graphAuth = require('../services/graphAuth');
const cvSubmissions = require('../services/cvSubmissions');
const cvDatabaseExcelExport = require('../services/cvDatabaseExcelExport');
const interviewEvaluations = require('../services/interviewEvaluations');
const interviewEvaluationExcelExport = require('../services/interviewEvaluationExcelExport');
const tardyExcelExport = require('../services/tardyExcelExport');
const interviewsExcelExport = require('../services/interviewsExcelExport');
const voiceCalls = require('../services/voiceCalls');
const hrUsers = require('../services/hrUsers');
const adminUsers = require('../services/adminUsers');
const { requireAdmin, requireSection, requireAdminSection, requireReplyAllowed, requireHrManageAccess } = require('./adminAuth');
const { isValidPassword, MIN_PASSWORD_LENGTH } = require('../utils/validators');

const router = express.Router();

// Memory storage (not disk) since the file only needs to pass through to
// WhatsApp/Drive, never persisted locally - 16MB comfortably covers a CV or
// photo while staying well under WhatsApp's own per-type limits.
const mediaUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 16 * 1024 * 1024 } });

function maskToken(token) {
  if (!token) return '';
  if (token.length <= 8) return '••••';
  return `${token.slice(0, 4)}••••${token.slice(-4)}`;
}

// ============================================================================
// Routes available to BOTH the admin account and office (HR) accounts.
// Every one of these forces filtering to req.adminOffice when the caller is
// an office account, ignoring any office/city value the request itself
// supplies - so a Lahore HR login can never see Faisalabad's data, even by
// editing the URL or query string by hand. `requireAdmin` is applied further
// down for everything else, so anything not listed in this block is
// admin-only by default (fails closed, not open).
// ============================================================================

// Tells the frontend who's logged in and what they can see - also doubles
// as the login-verification call (see frontend/src/api.js tryLogin), since
// it's the one endpoint guaranteed to work for both account types.
router.get('/me', (req, res) => {
  res.json({
    role: req.adminRole,
    office: req.adminOffice,
    username: req.adminUsername || null,
    // null here means "unrestricted/full access" for BOTH office and
    // restricted_admin roles - the frontend nav must treat null the same way
    // for either role (see App.jsx canAccess), not just for restricted_admin.
    permissions: req.adminRole === 'office' || req.adminRole === 'restricted_admin' ? req.adminPermissions : null,
    offices: req.adminRole === 'restricted_admin' ? req.adminOffices : null,
    canReply: req.adminRole === 'restricted_admin' ? req.adminCanReply : true,
    canManageHr: req.adminRole === 'restricted_admin' ? req.adminCanManageHr : false,
  });
});

// True if `req` can reach `section` under the same rules as requireSection
// (root admin always; HR unless explicitly narrowed via Assign Roles' Edit
// Access; restricted_admin only if explicitly granted) - used by routes like
// /unread-counts below that need a plain boolean rather than a 403.
function hasSection(req, section) {
  if (req.adminRole === 'admin') return true;
  if (req.adminRole === 'office') {
    return req.adminPermissions === null || req.adminPermissions === undefined || req.adminPermissions.includes(section);
  }
  return req.adminRole === 'restricted_admin' && req.adminPermissions.includes(section);
}

// Powers the sidebar's unread-count badges (see conversationsAdmin.
// getUnreadCounts). Always 200s, never 403s - a section a caller wasn't
// granted just contributes 0 rather than blocking the whole badge fetch,
// since this is only a hint, not detailed data.
router.get('/unread-counts', (req, res) => {
  const hasConversations = hasSection(req, 'conversations');
  const hasSocial = hasSection(req, 'socialchats');

  let officeScope = null;
  if (req.adminRole === 'office') officeScope = req.adminOffice;
  else if (req.adminRole === 'restricted_admin') officeScope = req.adminOffices;

  res.json(
    conversationsAdmin.getUnreadCounts({
      officeScope,
      includeConversations: hasConversations,
      includeSocial: hasSocial,
      createdAfter: req.adminHistoryCutoff,
    })
  );
});

// Powers the top-right notification bell's dropdown - same auth/scoping as
// /unread-counts just above (always 200s, a section the caller wasn't
// granted just contributes nothing rather than a 403), but returns the
// actual preview rows instead of a number.
router.get('/notifications/unread', (req, res) => {
  const hasConversations = hasSection(req, 'conversations');
  const hasSocial = hasSection(req, 'socialchats');

  let officeScope = null;
  if (req.adminRole === 'office') officeScope = req.adminOffice;
  else if (req.adminRole === 'restricted_admin') officeScope = req.adminOffices;

  res.json({
    items: conversationsAdmin.listUnreadPreviews({
      officeScope,
      includeConversations: hasConversations,
      includeSocial: hasSocial,
      createdAfter: req.adminHistoryCutoff,
    }),
  });
});

// Known tab gids for the real production spreadsheet (given directly by the
// business, not looked up) - used as the fast/reliable primary source below
// so this link never depends on a live Sheets API round trip. Falls back to
// googleSheets.getTabGid (a real metadata lookup by tab title) for any city
// not in this map, e.g. if a new office is added later.
const KNOWN_CITY_GIDS = {
  Islamabad: 1037276598,
  Faisalabad: 1997173483,
  Lahore: 934074517,
};

// Direct link to the leads Google Sheet, shown on the Leads tab for both
// account types (an explicit choice - the sheet has all 3 offices on
// separate tabs in one file, so this is a deliberate, known trade-off: any
// HR account with this link could browse another office's tab too, unlike
// everything else in the dashboard which stays fully isolated). When the
// caller belongs to exactly one office (an HR account, or a restricted_admin
// granted just one), the link deep-links straight to that office's tab via
// #gid=... so they land on their own data by default - Google Sheets' own
// tab bar at the bottom still lets them switch to another office manually.
// Root admins / multi-office accounts get the plain link unchanged.
router.get('/spreadsheet-link', async (req, res) => {
  const spreadsheetId = getConfig('spreadsheet_id', '');
  if (!spreadsheetId) return res.json({ url: null });

  let defaultCity = null;
  if (req.adminRole === 'office') defaultCity = req.adminOffice;
  else if (req.adminRole === 'restricted_admin' && req.adminOffices?.length === 1) defaultCity = req.adminOffices[0];

  let url = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`;
  if (defaultCity) {
    const gid = defaultCity in KNOWN_CITY_GIDS ? KNOWN_CITY_GIDS[defaultCity] : await googleSheets.getTabGid(defaultCity);
    if (gid !== null && gid !== undefined) url += `?gid=${gid}#gid=${gid}`;
  }
  res.json({ url });
});

// Minimal, safe per-office summary for the Dashboard tab - deliberately
// does NOT include phone_number_id/access tokens the way /offices does,
// since HR accounts should never see WhatsApp credentials, even their own
// office's. Dashboard is free/always-visible regardless of a restricted_admin
// account's permissions, so this isn't gated by requireSection.
router.get('/my-office', (req, res) => {
  const city = req.adminRole === 'office' ? req.adminOffice : req.query.city;
  if (!city) return res.status(400).json({ error: 'city is required.' });
  if (req.adminRole === 'restricted_admin' && !req.adminOffices.includes(city)) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }

  const office = whatsapp.getOfficeByCity(city);
  if (!office) return res.status(404).json({ error: `Unknown office "${city}".` });

  res.json({
    city: office.city,
    displayName: office.display_name,
    verified: !!office.verified,
  });
});

// For list endpoints that support "all offices" when none is specified
// (Leads, Interviews) - handles all three roles and returns either an
// already-sent-error signal ({ ok: false }) or a scope to pass straight into
// leadsService.listLeads/listInterviews: a single city string (HR, or an
// admin/restricted_admin who asked for one specific city), an array (a
// restricted_admin's full permitted office list, merged, when they didn't
// ask for one specific city), or null (true admin, no filter at all).
function resolveOfficeScopeFor(req, res) {
  if (req.adminRole === 'office') return { ok: true, scope: req.adminOffice };

  if (req.adminRole === 'restricted_admin') {
    const requested = req.query.city;
    if (requested) {
      if (!req.adminOffices.includes(requested)) {
        res.status(403).json({ error: 'You do not have access to this office.' });
        return { ok: false };
      }
      return { ok: true, scope: requested };
    }
    return { ok: true, scope: req.adminOffices };
  }

  return { ok: true, scope: req.query.city || null };
}

// Also readable by 'outcomeTracker' (the cut-down "Interview Outcomes" tab -
// see App.jsx OFFICE_NAV_ITEMS/ADMIN_NAV_ITEMS) - it reuses this exact same
// list, just rendered with far fewer columns, so an account granted ONLY
// that narrower section (not full 'leads') still gets data to show.
router.get('/leads', requireSection(['leads', 'outcomeTracker']), (req, res) => {
  const { ok, scope } = resolveOfficeScopeFor(req, res);
  if (!ok) return;
  res.json({ leads: leadsService.listLeads({ city: scope, createdAfter: req.adminHistoryCutoff }) });
});

// Scheduled Interviews tab - candidates who have a walk-in interview date on
// file (see conversation/flowEngine.js finalizeApplication), soonest first.
router.get('/interviews', requireSection('interviews'), (req, res) => {
  const { ok, scope } = resolveOfficeScopeFor(req, res);
  if (!ok) return;
  res.json({ interviews: leadsService.listInterviews({ city: scope, createdAfter: req.adminHistoryCutoff }) });
});

// Interview Outcomes tab's list - one row per REAL candidate (duplicates across
// cities / phone formats collapsed, see services/leads.js listUniqueCandidates),
// optionally narrowed by ?filter=scheduled|unscheduled. Leads and Scheduled
// Interviews keep showing per-city rows exactly as before; only this tab and
// its filtered exports dedupe.
router.get('/outcome-candidates', requireSection(['leads', 'interviews', 'outcomeTracker']), (req, res) => {
  const { ok, scope } = resolveOfficeScopeFor(req, res);
  if (!ok) return;
  const { filter } = req.query;
  const mode = filter === 'scheduled' || filter === 'unscheduled' ? filter : 'all';
  res.json({ leads: leadsService.listUniqueCandidates({ city: scope, createdAfter: req.adminHistoryCutoff, mode }) });
});

// Leads tab's Excel download - every interview scheduled on one specific
// calendar day when `date` is given (a plain 'YYYY-MM-DD', interpreted as a
// local calendar day, matching listInterviewsOnDate's day-boundary logic);
// or, when `filter=unscheduled`/`filter=scheduled` is given instead (see the
// Interview Outcomes tab's own filter - OutcomeTracker.jsx), every lead in
// scope with/without an interview date on file, for downloading just a
// calling list of candidates nobody's scheduled yet; or, with neither,
// every lead in scope regardless of interview date - matches the Leads
// table's own "all leads" default view. Despite living under Scheduled
// Interviews' 'interviews' section historically, this button is physically
// in the Leads AND Interview Outcomes tabs too - any of the three
// permissions is enough, so an account granted only one of them isn't
// handed a download button that 403s the moment they click it.
router.get('/interviews/export', requireSection(['interviews', 'leads', 'outcomeTracker']), async (req, res) => {
  const { ok, scope } = resolveOfficeScopeFor(req, res);
  if (!ok) return;
  const { date, filter } = req.query;

  let leads;
  let dateLabel = null;
  let filePrefix = null;
  if (date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ error: 'date must be in YYYY-MM-DD format.' });
    }
    const dateMs = new Date(`${date}T00:00:00`).getTime();
    if (Number.isNaN(dateMs)) {
      return res.status(400).json({ error: 'date is not a valid calendar date.' });
    }
    leads = leadsService.listInterviewsOnDate({ city: scope, dateMs, createdAfter: req.adminHistoryCutoff });
  } else if (filter === 'unscheduled') {
    // Deduped to one row per real candidate (see services/leads.js
    // listUniqueCandidates) - the same list the Interview Outcomes tab shows.
    leads = leadsService.listUniqueCandidates({ city: scope, createdAfter: req.adminHistoryCutoff, mode: 'unscheduled' });
    dateLabel = 'Unscheduled';
    filePrefix = 'Unscheduled_Candidates';
  } else if (filter === 'scheduled') {
    leads = leadsService.listUniqueCandidates({ city: scope, createdAfter: req.adminHistoryCutoff, mode: 'scheduled' });
    dateLabel = 'Scheduled';
    filePrefix = 'Scheduled_Candidates';
  } else {
    leads = leadsService.listLeads({ city: scope, createdAfter: req.adminHistoryCutoff });
  }

  const officeLabel = req.adminRole === 'office' ? req.adminOffice : Array.isArray(scope) ? scope.join(', ') : scope || '';
  const buffer = await interviewsExcelExport.buildInterviewsWorkbook(leads, { officeLabel, dateLabel: date || dateLabel });
  const fileName = interviewsExcelExport.buildFileName(officeLabel, date || null, filePrefix);

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
  res.send(Buffer.from(buffer));
});

// Shared office + history-cutoff check for the PATCH /leads/:id/* routes
// below: HR only their own office, a restricted_admin any of its offices,
// and an account with a history cutoff never touches a lead created before
// it. Sends the 404 itself and returns null when the caller can't touch it.
function findTouchableLead(req, res) {
  const lead = db.prepare('SELECT living_city, created_at FROM leads WHERE id = ?').get(req.params.id);
  const allowed =
    lead &&
    !(req.adminRole === 'office' && lead.living_city !== req.adminOffice) &&
    !(req.adminRole === 'restricted_admin' && !req.adminOffices.includes(lead.living_city)) &&
    !(req.adminHistoryCutoff && lead.created_at < req.adminHistoryCutoff);
  if (!allowed) {
    res.status(404).json({ error: 'Lead not found.' });
    return null;
  }
  return lead;
}

router.patch('/leads/:id/interview-done', requireSection('interviews'), (req, res) => {
  // HR can only toggle their own office's candidates - admin can toggle any -
  // a restricted_admin can toggle any candidate in ANY of their permitted offices.
  if (!findTouchableLead(req, res)) return;
  leadsService.setInterviewDone(req.params.id, !!req.body?.done);
  res.json({ ok: true });
});

// The Scheduled Interviews tab, the Leads tab, AND the Interview Outcomes
// tab all have this same multi-select outcome dropdown (see frontend
// InterviewScheduler.jsx, LeadsViewer.jsx, OutcomeTracker.jsx) - any ONE of
// 'interviews'/'leads'/'outcomeTracker' is enough to use it, so an account
// granted only the narrow Interview Outcomes tab doesn't get a silent 403
// the moment they touch the exact same dropdown Leads/Scheduled Interviews
// already expose. Multiple outcomes are stored as a JSON array.
//
// Two body shapes:
//   { add: [codes], remove: [codes] } - preferred; merged server-side into
//     the CURRENT stored array (see leads.mergeInterviewOutcome), so two HR
//     users editing the same lead at once never drop each other's outcomes.
//   { outcomes: [codes] | code | null } - legacy whole-array replace.
// Both respond { ok: true, outcomes: [resulting codes] }.
router.patch('/leads/:id/interview-outcome', requireSection(['interviews', 'leads', 'outcomeTracker']), async (req, res) => {
  const { add, remove } = req.body || {};
  if (add !== undefined || remove !== undefined) {
    const lists = [add ?? [], remove ?? []];
    if (!lists.every((l) => Array.isArray(l) && l.every((o) => leadsService.VALID_OUTCOMES.includes(o)))) {
      return res.status(400).json({ error: `add/remove must be arrays of: ${leadsService.VALID_OUTCOMES.join(', ')}.` });
    }
    if (!findTouchableLead(req, res)) return;
    const merged = await leadsService.mergeInterviewOutcome(req.params.id, { add: lists[0], remove: lists[1] });
    return res.json({ ok: true, outcomes: merged });
  }

  const outcomes = req.body?.outcomes ?? null;

  // Accept both legacy single-outcome format and new array format
  let outcomesArray = null;
  if (outcomes !== null) {
    if (Array.isArray(outcomes)) {
      outcomesArray = outcomes;
    } else if (typeof outcomes === 'string') {
      outcomesArray = [outcomes];
    } else {
      return res.status(400).json({ error: 'outcomes must be null or an array of outcome codes.' });
    }

    // Validate all outcomes
    for (const outcome of outcomesArray) {
      if (!leadsService.VALID_OUTCOMES.includes(outcome)) {
        return res.status(400).json({ error: `outcome must be null or one of: ${leadsService.VALID_OUTCOMES.join(', ')}.` });
      }
    }
  }

  if (!findTouchableLead(req, res)) return;

  const stored = await leadsService.setInterviewOutcome(req.params.id, outcomes);
  res.json({ ok: true, outcomes: stored });
});

// HR's free-text remark (see services/leads.js setHrRemark's comment) - same
// office-scoping and same three-way permission gate as the outcome dropdown
// right above it, since both live on the same row in the Interview Outcomes
// tab (and on Leads/Scheduled Interviews too). `remark` is plain text (a
// dropdown preset's own label, or whatever was typed into "Custom...") or
// null to clear it.
router.patch('/leads/:id/remark', requireSection(['interviews', 'leads', 'outcomeTracker']), (req, res) => {
  const remark = typeof req.body?.remark === 'string' ? req.body.remark.trim() : null;
  if (remark && remark.length > 500) {
    return res.status(400).json({ error: 'remark must be 500 characters or fewer.' });
  }

  if (!findTouchableLead(req, res)) return;

  leadsService.setHrRemark(req.params.id, remark);
  res.json({ ok: true });
});

// --- Tardy Points Policy: HR-facing summary/export/manual-flag -------------
// Reuses resolveOfficeScopeFor exactly like Leads/Interviews above - the
// actual attendance data comes from each office's own local sync agent (see
// routes/tardySync.js), never read here directly.

// HR can select more than one month at once (e.g. comparing July+August
// side by side) - the dashboard sends that as repeated ?month=2026-07&
// month=2026-08 query params, which Express already parses into an array
// on its own; a single ?month=2026-08 still arrives as a plain string
// (unchanged from before this existed). Shared here so /summary and
// /export validate and normalize it identically.
function parseMonthsParam(req, res) {
  // Custom date range (?from=2026-08-12&to=2026-09-12) takes over from
  // ?month= when present - returned as { from, to }, which every
  // tardyService month-taking function accepts in the same slot.
  const { from, to } = req.query;
  if (from || to) {
    const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
    if (!isDate(from) || !isDate(to)) {
      res.status(400).json({ error: 'from and to must both be valid dates in YYYY-MM-DD format.' });
      return null;
    }
    if (from > to) {
      res.status(400).json({ error: 'from date must not be after the to date.' });
      return null;
    }
    return { from, to };
  }
  const raw = req.query.month;
  if (!raw || (Array.isArray(raw) && raw.length === 0)) {
    res.status(400).json({ error: 'month is required, in YYYY-MM format.' });
    return null;
  }
  const months = Array.isArray(raw) ? raw : [raw];
  if (months.some((m) => typeof m !== 'string' || !/^\d{4}-\d{2}$/.test(m))) {
    res.status(400).json({ error: 'month must be in YYYY-MM format.' });
    return null;
  }
  // A single month stays a plain string (not a 1-element array) - keeps
  // every existing single-month caller/response shape exactly as it always
  // was, only actually behaving differently once more than one is selected.
  return months.length === 1 ? months[0] : months;
}

router.get('/tardy/summary', requireSection('tardy'), (req, res) => {
  const { ok, scope } = resolveOfficeScopeFor(req, res);
  if (!ok) return;
  const months = parseMonthsParam(req, res);
  if (months === null) return;
  res.json({ summary: tardyService.getMonthlySummary(scope, months) });
});

router.get('/tardy/export', requireSection('tardy'), async (req, res) => {
  const { ok, scope } = resolveOfficeScopeFor(req, res);
  if (!ok) return;
  const months = parseMonthsParam(req, res);
  if (months === null) return;
  const summary = tardyService.getMonthlySummary(scope, months);
  const officeLabel = req.adminRole === 'office' ? req.adminOffice : Array.isArray(scope) ? scope.join(', ') : scope || 'All Offices';
  const buffer = await tardyExcelExport.buildTardyReportWorkbook(summary, { officeLabel, month: months });
  const fileName = tardyExcelExport.buildFileName(officeLabel, months);

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
  res.send(Buffer.from(buffer));
});

// Read by both the Tardy Points tab (its own sync-issues display, gated on
// 'tardy') and the separate Tardy Sync Agents settings page (gated on
// 'tardySync', see App.jsx ADMIN_SETTINGS_KEYS) - either permission is
// enough to read this, since it's the same read-only status info either way.
router.get('/tardy/sync-health', requireSection(['tardy', 'tardySync']), (req, res) => {
  const { ok, scope } = resolveOfficeScopeFor(req, res);
  if (!ok) return;
  res.json({ runs: tardyService.getRecentSyncRuns(scope) });
});

// Manual "flag for HR review" toggle - a single office+employee action, so
// this resolves ONE concrete office (like /conversations below) rather than
// a scope, and double-checks the caller is actually allowed to touch it.
router.patch('/tardy/flag', requireSection('tardy'), (req, res) => {
  const { office, employeeId, month, flagged, notes } = req.body || {};
  if (!office || !employeeId || !month) {
    return res.status(400).json({ error: 'office, employeeId, and month are required.' });
  }
  if (req.adminRole === 'office' && office !== req.adminOffice) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  if (req.adminRole === 'restricted_admin' && !req.adminOffices.includes(office)) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  tardyService.setMonthlyFlag(office, employeeId, month, !!flagged, notes || '');
  res.json({ ok: true });
});

// Permanently deletes one employee's tardy records for one office+month -
// e.g. removing a bad test sync or a genuinely wrong entry. Same office-
// scoping as /tardy/flag above. Deliberately scoped to a single
// employee+month (matching what's actually shown/selected in the
// dashboard), not a bulk wipe - there is no "delete all tardy data" route,
// to keep this a precise, reviewable action rather than an easy way to
// accidentally erase a whole office's history.
router.delete('/tardy/records', requireSection('tardy'), (req, res) => {
  const { office, employeeId, month } = req.body || {};
  // `month` may be a single 'YYYY-MM' string or an array of them (HR
  // deleting across every month currently selected on screen at once).
  if (!office || !employeeId || !month || (Array.isArray(month) && month.length === 0)) {
    return res.status(400).json({ error: 'office, employeeId, and month are required.' });
  }
  // Or a custom range { from, to } of 'YYYY-MM-DD' dates.
  if (typeof month === 'object' && !Array.isArray(month)) {
    const okDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
    if (!okDate(month.from) || !okDate(month.to) || month.from > month.to) {
      return res.status(400).json({ error: 'month range must have valid from/to dates (YYYY-MM-DD).' });
    }
  }
  if (req.adminRole === 'office' && office !== req.adminOffice) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  if (req.adminRole === 'restricted_admin' && !req.adminOffices.includes(office)) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  const deleted = tardyService.deleteMonthlyRecords(office, employeeId, month);
  res.json({ ok: true, deleted });
});

// "Delete All" - every employee's tardy records for whatever office scope
// and month are CURRENTLY BEING VIEWED (same ?city=/resolveOfficeScopeFor
// resolution as GET /tardy/summary and /tardy/export, so an office-role HR
// account can only ever reach their own office here, same as everywhere
// else in this file) + one specific month. Never reaches more than one
// month or a wider office scope than the account already has.
router.delete('/tardy/records/all', requireSection('tardy'), (req, res) => {
  const { ok, scope } = resolveOfficeScopeFor(req, res);
  if (!ok) return;
  const months = parseMonthsParam(req, res);
  if (months === null) return;
  const deleted = tardyService.deleteAllRecordsForScope(scope, months);
  res.json({ ok: true, deleted });
});

// "Sync Now" button - asks that office's already-paired sync agent to run
// its sync cycle early instead of waiting for its normal interval (see
// tardyService.js requestSyncNow/shouldSyncNow). Does NOT itself reach into
// the office PC - it's purely a flag the agent's own polling loop picks up,
// same office-scoping as /tardy/flag above. Same either-section reasoning
// as /tardy/sync-health above - this is the actual button both the Tardy
// Points tab (legacy, 'tardy') and the dedicated Tardy Sync Agents settings
// page ('tardySync') call.
router.post('/tardy/sync-now', requireSection(['tardy', 'tardySync']), (req, res) => {
  const { office } = req.body || {};
  if (!office) return res.status(400).json({ error: 'office is required.' });
  if (req.adminRole === 'office' && office !== req.adminOffice) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  if (req.adminRole === 'restricted_admin' && !req.adminOffices.includes(office)) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  tardyService.requestSyncNow(office);
  res.json({ ok: true });
});

// Browser-side sync: HR's own browser reads TimeNet.db directly (via the
// File System Access API + sql.js - see frontend/src/localZkbioSync.js) and
// pushes the already-extracted records here, authenticated by their normal
// HR/admin login session instead of the machine-to-machine sync key
// routes/tardySync.js's /ingest uses - no separate background program or
// secret key needed on the office PC at all for this path. Same
// office-scoping as every other tardy route, same underlying processing
// (tardyService.ingestRecords) as the agent-based /ingest route. This is
// what the "Sync Now" button actually calls in a browser that supports the
// File System Access API (Chrome/Edge) - the same either-section reasoning
// as /tardy/sync-health above applies here too.
router.post('/tardy/sync-from-file', requireSection(['tardy', 'tardySync']), (req, res) => {
  const { office, records } = req.body || {};
  if (!office) return res.status(400).json({ error: 'office is required.' });
  if (records !== undefined && !Array.isArray(records)) {
    return res.status(400).json({ error: 'records must be an array if provided.' });
  }
  if (req.adminRole === 'office' && office !== req.adminOffice) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  if (req.adminRole === 'restricted_admin' && !req.adminOffices.includes(office)) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  const { synced, rejected } = tardyService.ingestRecords(office, records);
  res.json({ ok: true, recordsSynced: synced, rejected: rejected.length });
});

// Management Personnel list (see db/index.js's comment on
// tardy_management_personnel and tardyService.js getMonthlySummary) - HR
// adds an employee ID here to have their tardy calculated against the
// Management shift-start time instead of the regular Agent one, from that
// point on (retroactive across every already-synced day, not just future
// syncs). Same office-scoping as /tardy/flag above.
router.get('/tardy/management-personnel', requireSection('tardy'), (req, res) => {
  const { ok, scope } = resolveOfficeScopeFor(req, res);
  if (!ok) return;
  res.json({ managementPersonnel: tardyService.listManagementPersonnel(scope) });
});

router.post('/tardy/management-personnel', requireSection('tardy'), (req, res) => {
  const { office, employeeId, employeeName } = req.body || {};
  if (!office || !employeeId) {
    return res.status(400).json({ error: 'office and employeeId are required.' });
  }
  if (req.adminRole === 'office' && office !== req.adminOffice) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  if (req.adminRole === 'restricted_admin' && !req.adminOffices.includes(office)) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  const result = tardyService.addManagementPersonnel(office, employeeId, employeeName || '');
  res.json({ ok: true, employeeName: result.employeeName });
});

router.delete('/tardy/management-personnel', requireSection('tardy'), (req, res) => {
  const { office, employeeId } = req.body || {};
  if (!office || !employeeId) {
    return res.status(400).json({ error: 'office and employeeId are required.' });
  }
  if (req.adminRole === 'office' && office !== req.adminOffice) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  if (req.adminRole === 'restricted_admin' && !req.adminOffices.includes(office)) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  tardyService.removeManagementPersonnel(office, employeeId);
  res.json({ ok: true });
});

// Admin Staff attendance (see db/index.js's comment on
// tardy_admin_staff_records) - office staff never captured by the ZKBio
// sync agent at all (in every office, not just one), so HR manually enters
// their daily check-in/check-out here instead, which feeds into the exact
// same tardy_daily_records/points calculation as everyone else. Same
// office-scoping as Management Personnel/Day Override above.
router.get('/tardy/admin-staff', requireSection('tardy'), (req, res) => {
  const { ok, scope } = resolveOfficeScopeFor(req, res);
  if (!ok) return;
  res.json({ adminStaffRecords: tardyService.listAdminStaffRecords(scope, req.query.month || null) });
});

// No scheduledStartMinutes here at all - per explicit instruction, there
// is no separate settable "Scheduled Start" field for Admin Staff, ever.
// An employee's required time is bootstrapped from their own first-ever
// Check In and then stays fixed - UNLESS isNewShift is set (HR logging a
// real shift change, e.g. Ali moving from 1 PM-1 AM to 3 PM-3 AM), in
// which case THIS Check In becomes the new required time going forward,
// through this exact same form (see tardyService.js addAdminStaffRecord).
router.post('/tardy/admin-staff', requireSection('tardy'), (req, res) => {
  const { office, employeeId, employeeName, workDate, checkInMinutes, checkOutMinutes, isNewShift } = req.body || {};
  if (!office || !employeeId || !workDate) {
    return res.status(400).json({ error: 'office, employeeId, and workDate are required.' });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(workDate)) {
    return res.status(400).json({ error: 'workDate must be in YYYY-MM-DD format.' });
  }
  for (const [label, value] of [['checkInMinutes', checkInMinutes], ['checkOutMinutes', checkOutMinutes]]) {
    if (value != null && (!Number.isInteger(Number(value)) || Number(value) < 0 || Number(value) > 1439)) {
      return res.status(400).json({ error: `${label} must be an integer between 0 and 1439 (minutes since midnight), or omitted.` });
    }
  }
  if (isNewShift && checkInMinutes == null) {
    return res.status(400).json({ error: 'checkInMinutes is required when isNewShift is set - it becomes the new required time.' });
  }
  if (req.adminRole === 'office' && office !== req.adminOffice) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  if (req.adminRole === 'restricted_admin' && !req.adminOffices.includes(office)) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  const result = tardyService.addAdminStaffRecord(office, {
    employeeId,
    employeeName: employeeName || '',
    workDate,
    checkInMinutes: checkInMinutes != null ? Number(checkInMinutes) : null,
    checkOutMinutes: checkOutMinutes != null ? Number(checkOutMinutes) : null,
    isNewShift: !!isNewShift,
  });
  res.json({ ok: true, points: result.points, minutesLate: result.minutesLate, employeeName: result.employeeName, scheduledStartMinutes: result.scheduledStartMinutes });
});

router.delete('/tardy/admin-staff', requireSection('tardy'), (req, res) => {
  const { office, employeeId, workDate } = req.body || {};
  if (!office || !employeeId || !workDate) {
    return res.status(400).json({ error: 'office, employeeId, and workDate are required.' });
  }
  if (req.adminRole === 'office' && office !== req.adminOffice) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  if (req.adminRole === 'restricted_admin' && !req.adminOffices.includes(office)) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  tardyService.removeAdminStaffRecord(office, employeeId, workDate);
  res.json({ ok: true });
});

// Day overrides ("rain day") - per explicit instruction, some days the
// company gives everyone extra grace before tardy points start applying
// (e.g. heavy rain). Waives points for arrivals up to graceUntilMinutes
// (minutes since midnight) on one specific office+day; arrivals after that
// cutoff still get normal points even on a flagged day. The underlying
// service/table (tardyService.js setDayOverride/removeDayOverride/
// listDayOverrides, db/index.js tardy_day_overrides) already existed,
// built and tested, before this - these are its first routes.
router.get('/tardy/day-overrides', requireSection('tardy'), (req, res) => {
  const { ok, scope } = resolveOfficeScopeFor(req, res);
  if (!ok) return;
  res.json({ dayOverrides: tardyService.listDayOverrides(scope, req.query.month || null) });
});

router.post('/tardy/day-overrides', requireSection('tardy'), (req, res) => {
  const { office, workDate, graceUntilMinutes, reason } = req.body || {};
  if (!office || !workDate || graceUntilMinutes == null) {
    return res.status(400).json({ error: 'office, workDate, and graceUntilMinutes are required.' });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(workDate)) {
    return res.status(400).json({ error: 'workDate must be in YYYY-MM-DD format.' });
  }
  const minutes = Number(graceUntilMinutes);
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > 1439) {
    return res.status(400).json({ error: 'graceUntilMinutes must be an integer between 0 and 1439 (minutes since midnight).' });
  }
  if (req.adminRole === 'office' && office !== req.adminOffice) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  if (req.adminRole === 'restricted_admin' && !req.adminOffices.includes(office)) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  tardyService.setDayOverride(office, workDate, minutes, reason || '');
  res.json({ ok: true });
});

router.delete('/tardy/day-overrides', requireSection('tardy'), (req, res) => {
  const { office, workDate } = req.body || {};
  if (!office || !workDate) {
    return res.status(400).json({ error: 'office and workDate are required.' });
  }
  if (req.adminRole === 'office' && office !== req.adminOffice) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  if (req.adminRole === 'restricted_admin' && !req.adminOffices.includes(office)) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  tardyService.removeDayOverride(office, workDate);
  res.json({ ok: true });
});

// Company-wide holidays (see db/index.js's comment on tardy_holidays) - per
// explicit instruction, only Sunday is off by default and any OTHER day
// that needs to be off (Eid, a national holiday, etc.) gets added here once
// and applies to every office at once, unlike Day Override above (which is
// deliberately per-office). Adding/removing is root-admin-only
// (requireAdmin, not requireSection) since - unlike every other tardy
// route - this affects offices the caller may not even have visibility
// into; a restricted_admin scoped to one office must not be able to
// silently take every OTHER office off too. Listing is read-only info
// safe for anyone with 'tardy' access to see.
router.get('/tardy/holidays', requireSection('tardy'), (req, res) => {
  res.json({ holidays: tardyService.listHolidays(req.query.month || null) });
});

router.post('/tardy/holidays', requireAdmin, (req, res) => {
  const { workDate, reason } = req.body || {};
  if (!workDate) return res.status(400).json({ error: 'workDate is required.' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(workDate)) {
    return res.status(400).json({ error: 'workDate must be in YYYY-MM-DD format.' });
  }
  tardyService.addHoliday(workDate, reason || '');
  res.json({ ok: true });
});

router.delete('/tardy/holidays', requireAdmin, (req, res) => {
  const { workDate } = req.body || {};
  if (!workDate) return res.status(400).json({ error: 'workDate is required.' });
  tardyService.removeHoliday(workDate);
  res.json({ ok: true });
});

// The classification dropdown on every late/absent day in the expanded
// per-employee detail row (see db/index.js's comment on
// tardy_day_classifications) - `classification` one of
// tardyPolicy.DAY_CLASSIFICATION_KEYS, or null to clear back to
// unclassified. Same office-scoping as every other tardy route.
router.patch('/tardy/day-classification', requireSection('tardy'), (req, res) => {
  const { office, employeeId, workDate, classification } = req.body || {};
  if (!office || !employeeId || !workDate) {
    return res.status(400).json({ error: 'office, employeeId, and workDate are required.' });
  }
  if (classification != null && !tardyPolicy.DAY_CLASSIFICATION_KEYS.includes(classification)) {
    return res.status(400).json({ error: `classification must be null or one of: ${tardyPolicy.DAY_CLASSIFICATION_KEYS.join(', ')}.` });
  }
  if (req.adminRole === 'office' && office !== req.adminOffice) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  if (req.adminRole === 'restricted_admin' && !req.adminOffices.includes(office)) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  tardyService.setDayClassification(office, employeeId, workDate, classification);
  res.json({ ok: true });
});

// Manual points override - per explicit instruction, HR can directly type a
// corrected points total for one employee+month, overriding whatever was
// computed. `month` must be a single 'YYYY-MM' (unlike the summary/export
// routes, which accept several at once) - an override applies to exactly
// one month's contribution even when HR is viewing several months combined.
router.post('/tardy/points-overrides', requireSection('tardy'), (req, res) => {
  const { office, employeeId, month, overridePoints, reason } = req.body || {};
  if (!office || !employeeId || !month || overridePoints == null) {
    return res.status(400).json({ error: 'office, employeeId, month, and overridePoints are required.' });
  }
  if (!/^\d{4}-\d{2}$/.test(month)) {
    return res.status(400).json({ error: 'month must be in YYYY-MM format.' });
  }
  const points = Number(overridePoints);
  if (!Number.isInteger(points) || points < 0) {
    return res.status(400).json({ error: 'overridePoints must be a non-negative integer.' });
  }
  if (req.adminRole === 'office' && office !== req.adminOffice) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  if (req.adminRole === 'restricted_admin' && !req.adminOffices.includes(office)) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  tardyService.setPointsOverride(office, employeeId, month, points, reason || '');
  res.json({ ok: true });
});

router.delete('/tardy/points-overrides', requireSection('tardy'), (req, res) => {
  const { office, employeeId, month } = req.body || {};
  if (!office || !employeeId || !month) {
    return res.status(400).json({ error: 'office, employeeId, and month are required.' });
  }
  if (req.adminRole === 'office' && office !== req.adminOffice) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  if (req.adminRole === 'restricted_admin' && !req.adminOffices.includes(office)) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  tardyService.removePointsOverride(office, employeeId, month);
  res.json({ ok: true });
});

// Single-day manual override - per explicit instruction, HR can directly
// correct one specific late day's points for one employee (e.g. that late
// arrival was individually approved), distinct from the whole-month total
// override above and the office-wide day override further up.
router.post('/tardy/daily-points-overrides', requireSection('tardy'), (req, res) => {
  const { office, employeeId, workDate, overridePoints, reason } = req.body || {};
  if (!office || !employeeId || !workDate || overridePoints == null) {
    return res.status(400).json({ error: 'office, employeeId, workDate, and overridePoints are required.' });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(workDate)) {
    return res.status(400).json({ error: 'workDate must be in YYYY-MM-DD format.' });
  }
  const points = Number(overridePoints);
  if (!Number.isInteger(points) || points < 0) {
    return res.status(400).json({ error: 'overridePoints must be a non-negative integer.' });
  }
  if (req.adminRole === 'office' && office !== req.adminOffice) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  if (req.adminRole === 'restricted_admin' && !req.adminOffices.includes(office)) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  tardyService.setDailyPointsOverride(office, employeeId, workDate, points, reason || '');
  res.json({ ok: true });
});

router.delete('/tardy/daily-points-overrides', requireSection('tardy'), (req, res) => {
  const { office, employeeId, workDate } = req.body || {};
  if (!office || !employeeId || !workDate) {
    return res.status(400).json({ error: 'office, employeeId, and workDate are required.' });
  }
  if (req.adminRole === 'office' && office !== req.adminOffice) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  if (req.adminRole === 'restricted_admin' && !req.adminOffices.includes(office)) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  tardyService.removeDailyPointsOverride(office, employeeId, workDate);
  res.json({ ok: true });
});

// --- Conversations inbox: live chat view + human takeover ------------------
// WhatsApp only, one office at a time. An office (HR) account is always
// locked to its own office; the admin account may view any office by
// passing ?office=City (no password involved anymore - this used to be a
// separate per-office password gate, but that's now superseded by each
// office simply having its own login account instead, which is both
// simpler and covers the same requirement). A restricted_admin account may
// pass ?office=City too, but only if it's in their permitted list. While
// human_takeover is on for a contact, flowEngine.js skips the bot entirely
// for that contact - replies only go out through /reply below.

function resolveOfficeFor(req, res) {
  if (req.adminRole === 'office') return req.adminOffice;

  const requested = req.query.office || req.body?.office;
  if (!requested) {
    res.status(400).json({ error: 'office is required.' });
    return null;
  }

  if (req.adminRole === 'restricted_admin' && !req.adminOffices.includes(requested)) {
    res.status(403).json({ error: 'You do not have access to this office.' });
    return null;
  }

  return requested;
}

router.get('/conversations', requireSection('conversations'), (req, res) => {
  const office = resolveOfficeFor(req, res);
  if (!office) return;
  res.json({ conversations: conversationsAdmin.listConversations(office, { createdAfter: req.adminHistoryCutoff }) });
});

// ?markRead=0 = background poll of an open thread: read without clearing
// the shared unread flag (omit it on the explicit open of a chat).
router.get('/conversations/:contactId/messages', requireSection('conversations'), (req, res) => {
  const office = resolveOfficeFor(req, res);
  if (!office) return;
  try {
    const markRead = req.query.markRead !== '0' && req.query.markRead !== 'false';
    res.json({ messages: conversationsAdmin.getThread(req.params.contactId, office, 300, req.adminHistoryCutoff, { markRead }) });
  } catch (err) {
    res.status(404).json({ error: err.message });
  }
});

router.post('/conversations/:contactId/takeover', requireSection('conversations'), requireReplyAllowed, (req, res) => {
  const office = resolveOfficeFor(req, res);
  if (!office) return;
  const { enabled } = req.body || {};
  try {
    conversationsAdmin.setHumanTakeover(req.params.contactId, office, !!enabled, req.adminHistoryCutoff);
    res.json({ ok: true, humanTakeover: !!enabled });
  } catch (err) {
    res.status(404).json({ error: err.message });
  }
});

router.post('/conversations/:contactId/reply', requireSection('conversations'), requireReplyAllowed, async (req, res) => {
  const office = resolveOfficeFor(req, res);
  if (!office) return;
  const { text } = req.body || {};
  if (!text || !text.trim()) return res.status(400).json({ error: 'Message text is required.' });

  try {
    await conversationsAdmin.sendHumanReply(req.params.contactId, office, text.trim(), req.adminHistoryCutoff);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Lets HR attach a real file (image or document) from their own device while
// a chat is in human takeover - same office/contact enforcement as every
// other conversations route above, just with a file instead of JSON text.
router.post(
  '/conversations/:contactId/reply-media',
  requireSection('conversations'),
  requireReplyAllowed,
  mediaUpload.single('file'),
  async (req, res) => {
    const office = resolveOfficeFor(req, res);
    if (!office) return;
    if (!req.file) return res.status(400).json({ error: 'A file is required.' });

    const type = req.file.mimetype.startsWith('image/')
      ? 'image'
      : req.file.mimetype.startsWith('audio/')
      ? 'audio'
      : 'document';

    try {
      await conversationsAdmin.sendHumanMediaReply(
        req.params.contactId,
        office,
        { buffer: req.file.buffer, mimeType: req.file.mimetype, filename: req.file.originalname, type },
        req.adminHistoryCutoff
      );
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

// WhatsApp Business Calling (see services/callsAdmin.js + services/
// callSignaling.js). The actual call itself (SDP offer/answer, accept,
// reject, hangup) happens over the WebSocket, not REST - these routes only
// cover the pieces that fit a normal request/response: minting a WS auth
// token, requesting/checking call permission, and call history.

// A browser WebSocket handshake can't carry our Basic Auth header, so this
// authenticated REST call is what proves who's connecting before the /ws/
// calls upgrade is allowed - see callSignaling.mintWsToken. Office is locked
// here exactly like resolveOfficeFor: an HR account's token is permanently
// scoped to req.adminOffice; only the admin account gets office: null
// ("see every office's incoming calls"). canReply is threaded through too so
// a view-only restricted_admin's token can never be used to place/answer a
// call over the WebSocket, even though the REST layer already blocks it.
router.post('/ws-token', requireSection('conversations'), (req, res) => {
  const token = callSignaling.mintWsToken({
    role: req.adminRole,
    office: req.adminRole === 'office' ? req.adminOffice : null,
    offices: req.adminRole === 'restricted_admin' ? req.adminOffices : null,
    canReply: req.adminRole === 'restricted_admin' ? req.adminCanReply : true,
    username: req.adminUsername || null,
  });
  res.json({ token });
});

// Lets the Conversations UI hide the Call/Request-Permission button
// entirely when calling isn't actually turned on for this office - reads
// the local cache (see whatsapp.js getCallingSettings), no live Graph API
// call needed just to decide whether to show a button. Both roles can hit
// this (HR needs it for their own office's chat view), unlike the
// admin-only enable/disable-calling routes below.
router.get('/offices/:city/calling-enabled', requireSection('conversations'), (req, res) => {
  let city = req.adminRole === 'office' ? req.adminOffice : req.params.city;
  if (req.adminRole === 'restricted_admin' && !req.adminOffices.includes(city)) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  const office = whatsapp.getOfficeByCity(city);
  res.json({ enabled: office?.calling_status === 'ENABLED' });
});

router.get('/conversations/:contactId/call-permission', requireSection('conversations'), (req, res) => {
  const office = resolveOfficeFor(req, res);
  if (!office) return;
  try {
    res.json(callsAdmin.getCallPermissionStatus(req.params.contactId, office));
  } catch (err) {
    res.status(404).json({ error: err.message });
  }
});

router.post(
  '/conversations/:contactId/call-permission/request',
  requireSection('conversations'),
  requireReplyAllowed,
  async (req, res) => {
    const office = resolveOfficeFor(req, res);
    if (!office) return;
    try {
      await callsAdmin.requestCallPermission(req.params.contactId, office, { bodyText: req.body?.message });
      res.json({ ok: true });
    } catch (err) {
      const rateLimited = err.message.includes('maximum') || err.message.includes('already sent');
      res.status(rateLimited ? 429 : 500).json({ error: err.message });
    }
  }
);

router.get('/calls', requireSection('conversations'), (req, res) => {
  const office = resolveOfficeFor(req, res);
  if (!office) return;
  res.json({ calls: callsAdmin.listCalls(office, { contactId: req.query.contactId }) });
});

// Standalone "Call Log" tab (see services/callsAdmin.js listAllCalls) -
// every call across every office the caller can see, not scoped to a single
// contact/thread the way /calls above is (that one powers the small call-
// history strip inside an open Conversations thread). Its own grantable
// permission ("calllogs") - a restricted_admin needs it explicitly granted,
// same pattern as every other section; HR (office) accounts get it
// automatically. Reuses resolveOfficeScopeFor (defined above for
// Leads/Interviews) since the scoping rules are identical.
router.get('/call-log', requireSection('calllogs'), (req, res) => {
  const { ok, scope } = resolveOfficeScopeFor(req, res);
  if (!ok) return;
  res.json({ calls: callsAdmin.listAllCalls({ officeScope: scope, createdAfter: req.adminHistoryCutoff }) });
});

// ============================================================================
// Everything below this line used to be blanket admin-only via a single
// `router.use(requireAdmin)`. That's now split into two flavors, applied
// per-route: `requireAdmin` (root-only, no exceptions - Assign Roles/account
// management and destructive deletes) and `requireAdminSection('x')` (root
// admin OR a restricted_admin account explicitly granted section "x" - an
// office/HR login is still fully blocked from every route in this file from
// here down, exactly as before).
// ============================================================================

// --- Assign Roles: HR (office) account management --------------------------
// Root-admin: full access, any office, any account. A restricted_admin
// account explicitly granted canManageHr may ALSO create/list/delete HR
// logins, but only for offices in its own permitted list, and only the
// specific HR accounts IT ITSELF created (never the root admin's own
// directly-created HR logins for that office, and never another delegate's)
// - see requireHrManageAccess's doc comment in routes/adminAuth.js for why
// this is safe to delegate when admin_users management never is. Password
// reset stays root-only - not part of what's being delegated here.

// The fixed set of sections an HR (office) account has ever automatically
// had access to (see requireSection's null-permissions-means-unrestricted
// default) - the only ones Assign Roles' "Edit Access" can grant/deny for an
// HR login. Deliberately smaller than SECTION_KEYS below (admin_users'
// list) - HR was never eligible for the admin-tier sections (meta, social,
// webhook, google, company, learning) and still isn't; this can only narrow
// what an HR account already gets, never widen it beyond that.
const HR_SECTION_KEYS = ['conversations', 'socialchats', 'calllogs', 'interviews', 'leads', 'tardy', 'cvdatabase', 'referrals', 'evaluation', 'outcomeTracker'];

function sanitizeHrPermissions(input) {
  if (!Array.isArray(input)) return undefined; // omitted entirely -> leave unrestricted (createUser's default)
  return input.filter((p) => HR_SECTION_KEYS.includes(p));
}

router.get('/hr-users', requireHrManageAccess, (req, res) => {
  let users = hrUsers.listUsers();
  if (req.adminRole === 'restricted_admin') {
    users = users.filter((u) => u.created_by === req.adminUsername);
  }
  res.json({ users });
});

router.post('/hr-users', requireHrManageAccess, (req, res) => {
  const { username, password, office, shareHistory, permissions } = req.body || {};
  if (!username || !password || !office) {
    return res.status(400).json({ error: 'username, password, and office are required.' });
  }
  if (!isValidPassword(password)) {
    return res.status(400).json({ error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` });
  }
  if (!whatsapp.getOfficeByCity(office)) {
    return res.status(404).json({ error: `Unknown office "${office}".` });
  }
  if (req.adminRole === 'restricted_admin' && !req.adminOffices.includes(office)) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  try {
    hrUsers.createUser({
      username,
      password,
      office,
      createdBy: req.adminRole === 'restricted_admin' ? req.adminUsername : 'admin',
      shareHistory,
      permissions: sanitizeHrPermissions(permissions),
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message.includes('UNIQUE') ? 'That username is already taken.' : err.message });
  }
});

router.put('/hr-users/:id/password', requireAdmin, (req, res) => {
  const { password } = req.body || {};
  if (!password) return res.status(400).json({ error: 'password is required.' });
  if (!isValidPassword(password)) {
    return res.status(400).json({ error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` });
  }
  hrUsers.resetPassword(Number(req.params.id), password);
  res.json({ ok: true });
});

// Grants/removes specific access for an EXISTING HR login, per explicit
// instruction - e.g. give one office's HR account the Call Log tab it
// didn't start with, or take away Leads from another. Root-admin-only, same
// as password reset above (not delegated to a canManageHr restricted_admin -
// scope changes on an account stay a root decision). `permissions: null`
// (or omitted) resets the account back to unrestricted/full access.
router.put('/hr-users/:id/permissions', requireAdmin, (req, res) => {
  const { permissions } = req.body || {};
  if (!hrUsers.getUserById(Number(req.params.id))) {
    return res.status(404).json({ error: 'HR account not found.' });
  }
  hrUsers.updatePermissions(Number(req.params.id), permissions === null ? null : sanitizeHrPermissions(permissions) || null);
  res.json({ ok: true });
});

router.delete('/hr-users/:id', requireHrManageAccess, (req, res) => {
  if (req.adminRole === 'restricted_admin') {
    const target = hrUsers.getUserById(Number(req.params.id));
    // Same response either way (not found) whether the id doesn't exist or
    // it belongs to someone else's account - doesn't leak which is which.
    if (!target || target.created_by !== req.adminUsername) {
      return res.status(404).json({ error: 'HR account not found.' });
    }
  }
  hrUsers.deleteUser(Number(req.params.id));
  res.json({ ok: true });
});

// --- Assign Roles: custom Admin account management (granular permissions) -
// Also root-admin-only, never grantable - see services/adminUsers.js.

// 'tardySync' (Admin Settings -> Tardy Sync Agents, see frontend App.jsx) must
// be listed here too - sanitizePermissions below silently drops any key not in
// this list, so without it the checkbox in Assign Roles saved as nothing and
// showed up unticked again on the next edit.
const SECTION_KEYS = ['conversations', 'socialchats', 'calllogs', 'interviews', 'leads', 'tardy', 'tardySync', 'teamsSync', 'meta', 'social', 'webhook', 'google', 'company', 'templates', 'learning', 'cvdatabase', 'referrals', 'evaluation', 'outcomeTracker'];

function sanitizePermissions(input) {
  if (!Array.isArray(input)) return [];
  return input.filter((p) => SECTION_KEYS.includes(p));
}

function sanitizeOffices(input) {
  if (!Array.isArray(input)) return [];
  return input.filter((c) => !!whatsapp.getOfficeByCity(c));
}

router.get('/admin-users', requireAdmin, (req, res) => {
  res.json({ users: adminUsers.listUsers() });
});

router.post('/admin-users', requireAdmin, (req, res) => {
  const { username, password, permissions, offices, canReply, canManageHr, shareHistory } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ error: 'username and password are required.' });
  }
  if (!isValidPassword(password)) {
    return res.status(400).json({ error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` });
  }
  try {
    adminUsers.createUser({
      username,
      password,
      permissions: sanitizePermissions(permissions),
      offices: sanitizeOffices(offices),
      canReply,
      canManageHr,
      shareHistory,
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message.includes('UNIQUE') ? 'That username is already taken.' : err.message });
  }
});

router.put('/admin-users/:id/permissions', requireAdmin, (req, res) => {
  const { permissions, offices, canReply, canManageHr, shareHistory } = req.body || {};
  adminUsers.updatePermissions(Number(req.params.id), {
    permissions: sanitizePermissions(permissions),
    offices: sanitizeOffices(offices),
    canReply,
    canManageHr,
    shareHistory,
  });
  res.json({ ok: true });
});

router.put('/admin-users/:id/password', requireAdmin, (req, res) => {
  const { password } = req.body || {};
  if (!password) return res.status(400).json({ error: 'password is required.' });
  if (!isValidPassword(password)) {
    return res.status(400).json({ error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` });
  }
  adminUsers.resetPassword(Number(req.params.id), password);
  res.json({ ok: true });
});

router.delete('/admin-users/:id', requireAdmin, (req, res) => {
  adminUsers.deleteUser(Number(req.params.id));
  res.json({ ok: true });
});

// --- Social Media Chats: every Instagram/Messenger conversation, scoped ---
// by completed_city (see services/conversationsAdmin.js
// listSocialConversations) - "Interact with HR" is gone, but a candidate
// still picks a living city and finishes applying through the same apply
// flow on every channel, so THAT is what determines which office's HR sees
// their chat, per explicit instruction. `resolveOfficeScopeFor` (same helper
// Leads/Interviews use) resolves an admin/restricted_admin's `?city=` the
// same way it always has. Gated by requireSection - every HR (office)
// account gets this automatically, same as Conversations/Leads/Interviews;
// a restricted_admin still needs it explicitly granted (see SECTION_KEYS
// above).

router.get('/social-chats', requireSection('socialchats'), (req, res) => {
  const { ok, scope } = resolveOfficeScopeFor(req, res);
  if (!ok) return;
  res.json({ conversations: conversationsAdmin.listSocialConversations({ officeScope: scope, createdAfter: req.adminHistoryCutoff }) });
});

router.get('/social-chats/:contactId/messages', requireSection('socialchats'), (req, res) => {
  const { ok, scope } = resolveOfficeScopeFor(req, res);
  if (!ok) return;
  try {
    // Same ?markRead=0 poll flag as /conversations/:contactId/messages.
    const markRead = req.query.markRead !== '0' && req.query.markRead !== 'false';
    res.json({ messages: conversationsAdmin.getSocialThread(req.params.contactId, scope, 300, req.adminHistoryCutoff, { markRead }) });
  } catch (err) {
    res.status(404).json({ error: err.message });
  }
});

router.post(
  '/social-chats/:contactId/takeover',
  requireSection('socialchats'),
  requireReplyAllowed,
  (req, res) => {
    const { ok, scope } = resolveOfficeScopeFor(req, res);
    if (!ok) return;
    const { enabled } = req.body || {};
    try {
      conversationsAdmin.setSocialHumanTakeover(req.params.contactId, scope, !!enabled, req.adminHistoryCutoff);
      res.json({ ok: true, humanTakeover: !!enabled });
    } catch (err) {
      res.status(404).json({ error: err.message });
    }
  }
);

router.post('/social-chats/:contactId/reply', requireSection('socialchats'), requireReplyAllowed, async (req, res) => {
  const { ok, scope } = resolveOfficeScopeFor(req, res);
  if (!ok) return;
  const { text } = req.body || {};
  if (!text || !text.trim()) return res.status(400).json({ error: 'Message text is required.' });

  try {
    await conversationsAdmin.sendSocialReply(req.params.contactId, scope, text.trim(), req.adminHistoryCutoff);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post(
  '/social-chats/:contactId/reply-media',
  requireSection('socialchats'),
  requireReplyAllowed,
  mediaUpload.single('file'),
  async (req, res) => {
    const { ok, scope } = resolveOfficeScopeFor(req, res);
    if (!ok) return;
    if (!req.file) return res.status(400).json({ error: 'A file is required.' });

    const type = req.file.mimetype.startsWith('image/')
      ? 'image'
      : req.file.mimetype.startsWith('audio/')
      ? 'audio'
      : 'document';

    try {
      await conversationsAdmin.sendSocialMediaReply(
        req.params.contactId,
        scope,
        { buffer: req.file.buffer, mimeType: req.file.mimetype, filename: req.file.originalname, type },
        req.adminHistoryCutoff
      );
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

// --- Destructive CRM data management (admin-only, no exceptions) -----------
// Deleting a conversation or a lead is permanent and irreversible - never
// grantable to a restricted_admin account, regardless of what sections
// they've been given.

router.delete('/conversations/:contactId', requireAdmin, async (req, res) => {
  try {
    await conversationsAdmin.deleteConversation(req.params.contactId);
    res.json({ ok: true });
  } catch (err) {
    res.status(404).json({ error: err.message });
  }
});

router.delete('/leads/:id', requireAdmin, (req, res) => {
  try {
    leadsService.deleteLead(Number(req.params.id));
    res.json({ ok: true });
  } catch (err) {
    res.status(404).json({ error: err.message });
  }
});

// --- A. Meta WhatsApp Configuration (one card per office) -----------------

router.get('/offices', requireAdminSection('meta'), (req, res) => {
  let allOffices = whatsapp.getAllOffices();
  if (req.adminRole === 'restricted_admin') {
    allOffices = allOffices.filter((o) => req.adminOffices.includes(o.city));
  }
  const offices = allOffices.map((o) => ({
    city: o.city,
    phoneNumberId: o.phone_number_id,
    accessToken: maskToken(o.access_token),
    hasAccessToken: !!o.access_token,
    displayName: o.display_name,
    verified: !!o.verified,
    lastVerifiedAt: o.last_verified_at,
    driveFolderId: o.drive_folder_id || '',
    wabaId: o.waba_id || '',
    callingStatus: o.calling_status || 'NOT_SET',
    callingCheckedAt: o.calling_checked_at || null,
    botEnabled: !!o.bot_enabled,
    tardySyncApiKey: maskToken(o.tardy_sync_api_key),
    secondaryNumbers: whatsapp.listSecondaryNumbers(o.city).map((n) => ({
      phoneNumberId: n.phone_number_id,
      accessToken: maskToken(n.access_token),
      hasAccessToken: !!n.access_token,
      label: n.label || '',
      wabaId: n.waba_id || '',
      addedAt: n.added_at,
    })),
  }));
  res.json({ offices });
});

// A second (third, ...) real WhatsApp number that ALSO routes to this same
// office - see db/index.js's comment on office_secondary_numbers. Root-
// admin-only to add/remove (same tier as every other WhatsApp-credential
// route in this file) - a restricted_admin can still SEE them via the GET
// /offices response above if granted 'meta'.
router.post('/offices/:city/secondary-numbers', requireAdmin, (req, res) => {
  const { city } = req.params;
  if (!whatsapp.getOfficeByCity(city)) return res.status(404).json({ error: `Unknown office "${city}".` });
  const { phoneNumberId, accessToken, label, wabaId } = req.body || {};
  if (!phoneNumberId) return res.status(400).json({ error: 'phoneNumberId is required.' });

  // Editing an existing secondary number (e.g. just adding its WABA ID, or
  // relabeling it) doesn't need a fresh access token resubmitted every time -
  // same "blank = keep existing" convention the primary office's PUT route
  // uses - only a BRAND NEW number must supply one up front.
  const existing = whatsapp.getSecondaryNumber(phoneNumberId.trim());
  const resolvedAccessToken = (accessToken || '').trim() || existing?.access_token;
  if (!resolvedAccessToken) {
    return res.status(400).json({ error: 'accessToken is required for a new number.' });
  }

  try {
    whatsapp.addSecondaryNumber(city, {
      phoneNumberId: phoneNumberId.trim(),
      accessToken: resolvedAccessToken,
      label: (label || '').trim(),
      wabaId: (wabaId || '').trim(),
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.delete('/offices/:city/secondary-numbers/:phoneNumberId', requireAdmin, (req, res) => {
  whatsapp.removeSecondaryNumber(req.params.phoneNumberId);
  res.json({ ok: true });
});

// Same "Test Connection"/"Subscribe App to WABA"/"Check Subscriptions" trio
// every primary office card gets (see /offices/:city/test etc. below), but
// for one specific secondary number - looked up by its own phoneNumberId
// rather than derived from the office row, since a secondary number's
// credentials/WABA live in office_secondary_numbers, not offices.
router.post('/offices/:city/secondary-numbers/:phoneNumberId/test', requireAdminSection('meta'), async (req, res) => {
  if (!assertOfficeAllowed(req, res)) return;
  const secondary = whatsapp.getSecondaryNumber(req.params.phoneNumberId);
  if (!secondary || secondary.office !== req.params.city) {
    return res.status(404).json({ error: 'Secondary number not found for this office.' });
  }
  const result = await whatsapp.verifySecondaryNumberConnection(secondary.phone_number_id, secondary.access_token);
  res.json(result);
});

router.post('/offices/:city/secondary-numbers/:phoneNumberId/subscribe-waba', requireAdminSection('meta'), async (req, res) => {
  if (!assertOfficeAllowed(req, res)) return;
  const secondary = whatsapp.getSecondaryNumber(req.params.phoneNumberId);
  if (!secondary || secondary.office !== req.params.city) {
    return res.status(404).json({ error: 'Secondary number not found for this office.' });
  }
  const result = await whatsapp.subscribeAppToWaba(req.params.city, { wabaId: secondary.waba_id, accessToken: secondary.access_token });
  res.json(result);
});

router.get('/offices/:city/secondary-numbers/:phoneNumberId/waba-subscriptions', requireAdminSection('meta'), async (req, res) => {
  if (!assertOfficeAllowed(req, res)) return;
  const secondary = whatsapp.getSecondaryNumber(req.params.phoneNumberId);
  if (!secondary || secondary.office !== req.params.city) {
    return res.status(404).json({ error: 'Secondary number not found for this office.' });
  }
  const result = await whatsapp.getWabaSubscribedApps(req.params.city, { wabaId: secondary.waba_id, accessToken: secondary.access_token });
  res.json(result);
});

// Root-admin-only (matches every other WhatsApp-credential-style secret in
// this file) - hands this office's local sync agent a brand new key,
// immediately invalidating the old one. ALSO issues a short-lived one-time
// pairing code so nobody has to copy-paste the long key by hand: run
// `node pair.js <code>` on the office PC (see the tardy-sync-agent
// project's README/pair.js) and the agent fetches the real key itself via
// POST /api/tardy-sync/pair and writes its own .env - the raw key is still
// returned here too, as a manual fallback if the office PC can't reach the
// central server directly for some reason.
const PAIRING_CODE_TTL_MS = 15 * 60 * 1000;

function generatePairingCode() {
  return require('crypto').randomBytes(4).toString('hex').toUpperCase(); // e.g. "3F9A7C2D"
}

router.post('/offices/:city/tardy-sync-key/regenerate', requireAdmin, (req, res) => {
  const { city } = req.params;
  if (!whatsapp.getOfficeByCity(city)) return res.status(404).json({ error: `Unknown office "${city}".` });
  const newKey = require('crypto').randomBytes(24).toString('hex');
  const pairingCode = generatePairingCode();
  const pairingCodeExpiresAt = Date.now() + PAIRING_CODE_TTL_MS;
  db.prepare(
    'UPDATE offices SET tardy_sync_api_key = ?, tardy_sync_setup_code = ?, tardy_sync_setup_code_expires_at = ? WHERE city = ?'
  ).run(newKey, pairingCode, pairingCodeExpiresAt, city);
  res.json({ ok: true, tardySyncApiKey: newKey, pairingCode, pairingCodeExpiresAt }); // the one time the REAL key value is ever returned, not masked
});

// Interview Confirmation Voice Agent's shared secret - a fully separate
// module (see services/voiceCalls.js, routes/voiceCalls.js), just exposed
// here for convenience next to the tardy sync key above. Company-wide, not
// per-office, so this is a single value rather than one row per city.
router.get('/voice-agent-key', requireAdmin, (req, res) => {
  res.json({ voiceAgentApiKey: maskToken(voiceCalls.getOrCreateVoiceAgentApiKey()) });
});

router.post('/voice-agent-key/regenerate', requireAdmin, (req, res) => {
  res.json({ ok: true, voiceAgentApiKey: voiceCalls.regenerateVoiceAgentApiKey() }); // the one time the REAL value is ever returned, not masked
});

// Every /offices/:city/* route below needs the SAME "is this restricted_admin
// actually allowed to touch this specific city" check - a restricted_admin
// could otherwise reach ANY city's config just by changing the URL, even one
// they weren't granted, since requireAdminSection('meta') alone only checks
// the section, not the specific office.
function assertOfficeAllowed(req, res) {
  if (req.adminRole === 'restricted_admin' && !req.adminOffices.includes(req.params.city)) {
    res.status(403).json({ error: 'You do not have access to this office.' });
    return false;
  }
  return true;
}

router.put('/offices/:city', requireAdminSection('meta'), (req, res) => {
  if (!assertOfficeAllowed(req, res)) return;
  const { city } = req.params;
  const { phoneNumberId, accessToken, driveFolderId, wabaId } = req.body;

  const office = whatsapp.getOfficeByCity(city);
  if (!office) return res.status(404).json({ error: `Unknown office "${city}".` });

  whatsapp.upsertOfficeCredentials(city, {
    phone_number_id: typeof phoneNumberId === 'string' ? phoneNumberId.trim() : office.phone_number_id,
    access_token: (accessToken || '').trim() || office.access_token, // keep existing token if blank (masked) was submitted
  });

  if (typeof driveFolderId === 'string') {
    whatsapp.setOfficeDriveFolder(city, driveFolderId.trim());
  }
  if (typeof wabaId === 'string') {
    whatsapp.setOfficeWabaId(city, wabaId.trim());
  }

  res.json({ ok: true });
});

// The real "connect a number" action: checks the details with Meta, registers
// the number, subscribes the app, and only then saves (see
// services/whatsappConnect.js). target 'secondary' = an extra number for the
// office, root-admin-only like the other extra-number routes above.
router.post('/offices/:city/connect-number', requireAdminSection('meta'), async (req, res, next) => {
  if (!assertOfficeAllowed(req, res)) return;
  const { city } = req.params;
  if (!whatsapp.getOfficeByCity(city)) return res.status(404).json({ error: `Unknown office "${city}".` });
  const { target, phoneNumberId, accessToken, wabaId, label, pin, siteUrl } = req.body || {};
  if (target === 'secondary' && req.adminRole !== 'admin') {
    return res.status(403).json({ error: 'Only the main admin can add extra numbers.' });
  }
  try {
    res.json(
      await whatsappConnect.connectNumber({
        city,
        target: target === 'secondary' ? 'secondary' : 'primary',
        phoneNumberId,
        accessToken,
        wabaId,
        label,
        pin,
        siteUrl,
      })
    );
  } catch (err) {
    next(err);
  }
});

// Production setup step: subscribes this app to the office's WhatsApp
// Business Account so real inbound messages actually reach our webhook -
// without this, the WABA defaults to routing messages to Meta's own
// internal test app instead. Safe to call again later; done once per WABA.
router.post('/offices/:city/subscribe-waba', requireAdminSection('meta'), async (req, res) => {
  if (!assertOfficeAllowed(req, res)) return;
  const { city } = req.params;
  const result = await whatsapp.subscribeAppToWaba(city);
  res.json(result);
});

// Finishes the WhatsApp Embedded Signup QR flow (see whatsapp-connect.html,
// a separate static page - NOT part of the React admin app, deployed
// alongside it) in one shot: exchanges the short-lived `code` the popup
// handed back for a real access token (server-side only - needs the App
// Secret), saves it + the WABA/phone number ids onto this office, then
// immediately subscribes the app to the WABA so real messages actually
// start arriving. Gated the same as every other WhatsApp-credential route
// in this file - the page itself prompts whoever runs it for an admin
// login and sends it as this same Basic Auth header, it's never hardcoded
// into the public HTML.
router.post('/offices/:city/whatsapp-embedded-signup', requireAdminSection('meta'), async (req, res) => {
  if (!assertOfficeAllowed(req, res)) return;
  const { city } = req.params;
  const { code, wabaId, siteUrl } = req.body || {};
  if (!code || !wabaId) {
    return res.status(400).json({ error: 'code and wabaId are both required.' });
  }
  const office = whatsapp.getOfficeByCity(city);
  if (!office) return res.status(404).json({ error: `Unknown office "${city}".` });

  const exchange = await whatsapp.exchangeEmbeddedSignupCode(code);
  if (!exchange.ok) return res.status(400).json({ step: 'exchange', error: exchange.error });

  // Meta's popup leaves the phone number ID out for some sign-ups.
  const phoneNumberId = req.body.phoneNumberId || (await whatsappConnect.findPhoneNumberId(wabaId, exchange.accessToken));
  if (!phoneNumberId) {
    return res.status(400).json({ step: 'phone', error: 'Meta connected the account but did not say which number. Copy its Phone Number ID from WhatsApp Manager and connect it from Admin Settings.' });
  }
  const result = await whatsappConnect.connectNumber({ city, phoneNumberId, accessToken: exchange.accessToken, wabaId, siteUrl });
  if (!result.ok) return res.status(400).json({ step: 'connect', error: result.error, steps: result.steps });
  res.json({ ok: true, subscribed: true, subscribeError: null, steps: result.steps, expiresIn: exchange.expiresIn });
});

router.get('/offices/:city/waba-subscriptions', requireAdminSection('meta'), async (req, res) => {
  if (!assertOfficeAllowed(req, res)) return;
  const { city } = req.params;
  const result = await whatsapp.getWabaSubscribedApps(city);
  res.json(result);
});

// WhatsApp Business Calling (see services/callsAdmin.js for the HR-facing
// permission/call logic built on top of this) - admin-only since it changes
// a live setting on the office's real WhatsApp number.
router.get('/offices/:city/calling-status', requireAdminSection('meta'), async (req, res) => {
  if (!assertOfficeAllowed(req, res)) return;
  const result = await whatsapp.getCallingSettings(req.params.city);
  res.json(result);
});
router.post('/offices/:city/enable-calling', requireAdminSection('meta'), async (req, res) => {
  if (!assertOfficeAllowed(req, res)) return;
  const result = await whatsapp.enableCalling(req.params.city);
  res.json(result);
});
router.post('/offices/:city/disable-calling', requireAdminSection('meta'), async (req, res) => {
  if (!assertOfficeAllowed(req, res)) return;
  const result = await whatsapp.disableCalling(req.params.city);
  res.json(result);
});

// Pauses/resumes this office's WhatsApp bot without touching its saved
// credentials - the number stays fully configured, it just stops
// auto-replying (see routes/webhook.js handleWhatsAppPayload). Purely a DB
// flag, unlike enable-calling/disable-calling which make a live Meta call.
router.post('/offices/:city/bot-enabled', requireAdminSection('meta'), (req, res) => {
  if (!assertOfficeAllowed(req, res)) return;
  const { city } = req.params;
  const office = whatsapp.getOfficeByCity(city);
  if (!office) return res.status(404).json({ error: `Unknown office "${city}".` });

  const { enabled } = req.body || {};
  whatsapp.setOfficeBotEnabled(city, !!enabled);
  res.json({ ok: true, botEnabled: !!enabled });
});

router.post('/offices/:city/drive-test', requireAdminSection('meta'), async (req, res) => {
  if (!assertOfficeAllowed(req, res)) return;
  const { city } = req.params;
  const office = whatsapp.getOfficeByCity(city);
  if (!office) return res.status(404).json({ error: `Unknown office "${city}".` });
  const result = await googleDrive.testConnection(office.drive_folder_id || null);
  res.json(result);
});

router.post('/offices/:city/test', requireAdminSection('meta'), async (req, res) => {
  if (!assertOfficeAllowed(req, res)) return;
  const { city } = req.params;
  const result = await whatsapp.verifyOfficeConnection(city);
  res.json(result);
});

// --- B. Shared Webhook Settings --------------------------------------------

router.get('/webhook-settings', requireAdminSection('webhook'), (req, res) => {
  res.json({
    verifyToken: getConfig('verify_token'),
    webhookPath: '/api/webhook/whatsapp',
  });
});

router.put('/webhook-settings', requireAdminSection('webhook'), (req, res) => {
  const { verifyToken } = req.body;
  if (typeof verifyToken === 'string' && verifyToken.trim()) {
    // Stored JSON-encoded: getConfig JSON.parses every value, so a raw
    // numeric-looking token ("123456") would come back as a number and
    // never === the string Meta sends to the webhook verify check.
    setConfig('verify_token', JSON.stringify(verifyToken.trim()));
  }
  res.json({ ok: true });
});

// --- B2. Social Integrations (Facebook Messenger + Instagram) --------------
// Unlike WhatsApp, these are single, company-wide accounts (one Facebook
// Page linked to one Instagram Business account) rather than per-office -
// candidates from either platform go through the same apply flow, but are
// asked for their phone number explicitly since neither platform exposes
// one the way WhatsApp does.

router.get('/social', requireAdminSection('social'), (req, res) => {
  const messengerToken = getConfig('messenger_page_access_token', '');
  const instagramToken = getConfig('instagram_access_token', '');
  res.json({
    messenger: {
      pageId: getConfig('messenger_page_id', ''),
      accessToken: maskToken(messengerToken),
      hasAccessToken: !!messengerToken,
    },
    instagram: {
      businessAccountId: getConfig('instagram_business_account_id', ''),
      accessToken: maskToken(instagramToken),
      hasAccessToken: !!instagramToken,
    },
    // Master switch for services/commentHandling.js - default OFF (see that
    // file's own circuit breaker, which also flips this back off on its own
    // if it ever detects a reply loop, regardless of what's saved here).
    commentsAutoReplyEnabled: getConfig('comments_auto_reply_enabled', false),
    // Per-channel on/off for the DM bot itself (see routes/webhook.js
    // handleMetaMessagingPayload) - pauses auto-replies without touching the
    // saved Page/IG credentials above. Defaults to on.
    messengerBotEnabled: getConfig('messenger_bot_enabled', true),
    instagramBotEnabled: getConfig('instagram_bot_enabled', true),
  });
});

router.put('/social', requireAdminSection('social'), (req, res) => {
  const {
    messengerPageId,
    messengerAccessToken,
    instagramBusinessAccountId,
    instagramAccessToken,
    commentsAutoReplyEnabled,
    messengerBotEnabled,
    instagramBotEnabled,
  } = req.body;

  if (typeof messengerPageId === 'string') setConfig('messenger_page_id', messengerPageId.trim());
  if (messengerAccessToken) setConfig('messenger_page_access_token', messengerAccessToken.trim());
  if (typeof instagramBusinessAccountId === 'string') {
    setConfig('instagram_business_account_id', instagramBusinessAccountId.trim());
  }
  if (instagramAccessToken) setConfig('instagram_access_token', instagramAccessToken.trim());
  if (typeof commentsAutoReplyEnabled === 'boolean') setConfig('comments_auto_reply_enabled', commentsAutoReplyEnabled);
  if (typeof messengerBotEnabled === 'boolean') setConfig('messenger_bot_enabled', messengerBotEnabled);
  if (typeof instagramBotEnabled === 'boolean') setConfig('instagram_bot_enabled', instagramBotEnabled);

  res.json({ ok: true });
});

router.post('/social/:channel/test', requireAdminSection('social'), async (req, res) => {
  const { channel } = req.params;
  if (channel !== 'messenger' && channel !== 'instagram') {
    return res.status(400).json({ error: 'channel must be "messenger" or "instagram".' });
  }
  const result = await metaMessaging.verifyConnection(channel);
  res.json(result);
});

// --- C. Google Integration ---------------------------------------------------

router.get('/google', requireAdminSection('google'), (req, res) => {
  res.json({
    spreadsheetId: getConfig('spreadsheet_id', ''),
    driveFolderId: getConfig('drive_folder_id', ''),
    serviceAccountConfigured: isGoogleConfigured(),
  });
});

router.put('/google', requireAdminSection('google'), (req, res) => {
  const { spreadsheetId, driveFolderId } = req.body;
  if (typeof spreadsheetId === 'string') setConfig('spreadsheet_id', spreadsheetId.trim());
  if (typeof driveFolderId === 'string') setConfig('drive_folder_id', driveFolderId.trim());
  res.json({ ok: true });
});

router.post('/google/test', requireAdminSection('google'), async (req, res) => {
  const [sheets, drive] = await Promise.all([googleSheets.testConnection(), googleDrive.testConnection()]);
  res.json({ sheets, drive });
});

// --- C2. "Sign in with Google" - auto-discover Spreadsheet ID / Drive Folder ID ---
// Separate from the service account above: this lets the admin pick their
// spreadsheet/folder from their own Google Drive instead of hunting for IDs
// in a URL, and auto-shares the pick with the service account so it works.

router.get('/google-oauth/status', requireAdminSection('google'), (req, res) => {
  res.json({
    appConfigured: googleOAuth.isOAuthAppConfigured(),
    connected: googleOAuth.isConnected(),
    email: googleOAuth.getConnectedEmail(),
  });
});

router.get('/google-oauth/start', requireAdminSection('google'), (req, res) => {
  try {
    const authUrl = googleOAuth.generateAuthUrl();
    res.json({ authUrl });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/google-oauth/disconnect', requireAdminSection('google'), (req, res) => {
  googleOAuth.disconnect();
  res.json({ ok: true });
});

router.get('/google-oauth/spreadsheets', requireAdminSection('google'), async (req, res) => {
  try {
    const files = await googleOAuth.listSpreadsheets();
    res.json({ files });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.get('/google-oauth/folders', requireAdminSection('google'), async (req, res) => {
  try {
    const files = await googleOAuth.listFolders();
    res.json({ files });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/google-oauth/select-spreadsheet', requireAdminSection('google'), async (req, res) => {
  const { fileId } = req.body;
  if (!fileId) return res.status(400).json({ error: 'fileId is required.' });

  setConfig('spreadsheet_id', fileId);
  const shareResult = await googleOAuth.shareWithServiceAccount(fileId);
  res.json({ ok: true, spreadsheetId: fileId, shareResult });
});

// If `city` is provided, the folder is assigned to that office specifically
// (per-office CV storage); otherwise it's saved as the single shared
// fallback folder used by any office without its own folder configured.
router.post('/google-oauth/select-folder', requireAdminSection('google'), async (req, res) => {
  const { fileId, city } = req.body;
  if (!fileId) return res.status(400).json({ error: 'fileId is required.' });

  if (city) {
    if (req.adminRole === 'restricted_admin' && !req.adminOffices.includes(city)) {
      return res.status(403).json({ error: 'You do not have access to this office.' });
    }
    const office = whatsapp.getOfficeByCity(city);
    if (!office) return res.status(404).json({ error: `Unknown office "${city}".` });
    whatsapp.setOfficeDriveFolder(city, fileId);
  } else {
    setConfig('drive_folder_id', fileId);
  }

  const shareResult = await googleOAuth.shareWithServiceAccount(fileId);
  res.json({ ok: true, driveFolderId: fileId, city: city || null, shareResult });
});

// --- D. Company Info Editor --------------------------------------------------

router.get('/company-info', requireAdminSection('company'), (req, res) => {
  res.json(companyInfo.getKnowledge());
});

function actorName(req) {
  return req.adminUsername || (req.adminRole === 'admin' ? 'Admin' : null);
}

router.put('/company-info', requireAdminSection('company'), (req, res) => {
  const body = req.body || {};
  if (body.openRoles !== undefined) {
    if (!Array.isArray(body.openRoles) || body.openRoles.length === 0) {
      return res.status(400).json({ error: 'At least one open position is required.' });
    }
    const titles = body.openRoles.map((r) => String(r?.title || '').trim());
    if (titles.some((t) => !t)) return res.status(400).json({ error: 'Every position needs a job title.' });
    const lower = titles.map((t) => t.toLowerCase());
    if (new Set(lower).size !== lower.length) {
      return res.status(400).json({ error: 'Two positions have the same job title - each position title must be unique.' });
    }
  }
  if (body.basicSalary !== undefined && !(Number(body.basicSalary) >= 0)) {
    return res.status(400).json({ error: 'Default basic salary must be a number.' });
  }
  try {
    const { knowledge, roleRenames } = companyInfo.updateKnowledgeDetailed(body, {
      updatedBy: actorName(req),
      expectedVersion: body._version,
    });
    for (const [oldTitle, newTitle] of Object.entries(roleRenames)) {
      messageTemplates.renameRole(oldTitle, newTitle);
    }
    res.json(knowledge);
  } catch (err) {
    if (err.status === 409) return res.status(409).json({ error: err.message, current: err.current });
    throw err;
  }
});

// --- D2. Message Templates - the exact wording the bot sends for the
// Walk-in Interview invite (reused verbatim for reschedule confirmations
// too, see conversation/messages.js rescheduleConfirmed) - config key
// 'interview_invite_template' holds the admin's custom version; unset means
// "use the built-in default", which is also what a candidate sees before
// anyone has ever customized it.
// Scoped templates (per office x per position). See
// services/messageTemplates.js for the most-specific-wins rule.

// Everything the editor needs in one call: template definitions (label,
// default text, placeholders), every saved custom version, and the current
// offices/positions to scope by.
router.get('/message-templates', requireAdminSection('templates'), (req, res) => {
  const k = companyInfo.getKnowledge();
  res.json({
    templates: messageTemplates.definitions(),
    overrides: messageTemplates.listOverrides(),
    cities: Object.keys(k.offices || {}),
    roles: (k.openRoles || []).map((r) => r.title),
  });
});

// Live preview with a sample candidate, using the real Company Info values
// for the chosen office/position - so HR sees exactly what will be sent.
router.post('/message-templates/preview', requireAdminSection('templates'), (req, res) => {
  const { key, city, role, body } = req.body || {};
  if (!messageTemplates.isKnownKey(key)) return res.status(400).json({ error: 'Unknown template.' });
  const k = companyInfo.getKnowledge();
  const previewCity = city && city !== '*' && k.offices[city] ? city : Object.keys(k.offices)[0];
  const previewRole = role && role !== '*' ? role : k.openRoles?.[0]?.title || 'Business Sales Executive';
  const text = messages.previewTemplate(key, {
    knowledge: k,
    city: previewCity,
    role: previewRole,
    body: typeof body === 'string' ? body : null,
  });
  res.json({ text, city: previewCity, role: previewRole });
});

router.put('/message-templates/:key', requireAdminSection('templates'), (req, res, next) => {
  if (req.params.key === 'interview-invite') return next(); // legacy route below
  const { city, role, body, expectedUpdatedAt } = req.body || {};
  try {
    const saved = messageTemplates.saveOverride({
      key: req.params.key,
      city,
      role,
      body,
      expectedUpdatedAt,
      updatedBy: actorName(req),
    });
    res.json({ ok: true, override: saved });
  } catch (err) {
    if (err instanceof messageTemplates.TemplateError) {
      return res.status(err.status).json({ error: err.message, current: err.current || null });
    }
    throw err;
  }
});

router.delete('/message-templates/:key', requireAdminSection('templates'), (req, res) => {
  const { city, role } = req.query;
  try {
    messageTemplates.deleteOverride({ key: req.params.key, city, role });
    res.json({ ok: true });
  } catch (err) {
    if (err instanceof messageTemplates.TemplateError) return res.status(err.status).json({ error: err.message });
    throw err;
  }
});

// Legacy single-template endpoints (kept for backward compatibility) - they
// read/write the "All offices / All positions" Interview Invite.
router.get('/message-templates/interview-invite', requireAdminSection('templates'), (req, res) => {
  const global = messageTemplates.getOverride('interview_invite', '*', '*');
  res.json({
    template: global ? global.body : getConfig('interview_invite_template', null),
    default: messages.DEFAULT_INTERVIEW_INVITE_TEMPLATE,
    placeholders: messageTemplates.TEMPLATE_DEFS.interview_invite.placeholders.map((p) => p.key),
  });
});

router.put('/message-templates/interview-invite', requireAdminSection('templates'), (req, res) => {
  const { template } = req.body || {};
  if (typeof template !== 'string' || !template.trim()) {
    messageTemplates.deleteOverride({ key: 'interview_invite', city: '*', role: '*' });
    return res.json({ ok: true, template: null });
  }
  try {
    messageTemplates.saveOverride({ key: 'interview_invite', city: '*', role: '*', body: template, updatedBy: actorName(req) });
  } catch (err) {
    if (err instanceof messageTemplates.TemplateError) return res.status(err.status).json({ error: err.message });
    throw err;
  }
  res.json({ ok: true, template });
});

// --- E. CV Database - walk-in candidate check-in submissions (see
// db/index.js's comment on cv_submissions, routes/publicForms.js for how
// they actually arrive) - office-scoped exactly like Leads above: the
// candidate picks their own city on the public form (routes/publicForms.js),
// and that's what segregates the submission to that office's HR - an
// ordinary HR/office login only ever sees their own office's candidates,
// same as everywhere else in the app, never another office's. root admin
// sees everything (optionally filtered via ?city=); a restricted_admin is
// scoped to whichever offices it's been granted, same as resolveOfficeScopeFor
// everywhere else.

// The QR code linking to GET /apply (see publicForms.js) needs an actual
// externally-reachable URL, not window.location.origin - the dashboard
// itself is very often viewed at localhost during dev/testing, which means
// nothing to a candidate's phone. PUBLIC_BASE_URL (.env) is the same ngrok
// domain already used for Meta media URLs (see conversationsAdmin.js) - it
// tunnels the whole backend, not just /api/webhook, so /apply is reachable
// through it too as long as ngrok is actually running. Not office-specific
// (one shared form/QR code for every office - the candidate picks their own
// city ON the form), so no scoping needed here.
router.get('/cv-submissions/public-base-url', requireSection('cvdatabase'), (req, res) => {
  res.json({ publicBaseUrl: process.env.PUBLIC_BASE_URL || null });
});

router.get('/cv-submissions', requireSection('cvdatabase'), (req, res) => {
  const { ok, scope } = resolveOfficeScopeFor(req, res);
  if (!ok) return;
  res.json({ submissions: cvSubmissions.listSubmissions({ city: scope, createdAfter: req.adminHistoryCutoff }) });
});

router.get('/cv-submissions/export', requireSection('cvdatabase'), async (req, res) => {
  const { ok, scope } = resolveOfficeScopeFor(req, res);
  if (!ok) return;

  const { date, status } = req.query;
  let dateMs = null;
  if (date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ error: 'date must be in YYYY-MM-DD format.' });
    }
    dateMs = new Date(`${date}T00:00:00`).getTime();
    if (Number.isNaN(dateMs)) {
      return res.status(400).json({ error: 'date is not a valid calendar date.' });
    }
  }
  if (status && !cvSubmissions.STATUS_OPTIONS.includes(status)) {
    return res.status(400).json({ error: `status must be one of: ${cvSubmissions.STATUS_OPTIONS.join(', ')}.` });
  }

  const buffer = await cvDatabaseExcelExport.buildCvDatabaseWorkbook(
    cvSubmissions.listSubmissions({ city: scope, createdAfter: req.adminHistoryCutoff, dateMs, status: status || null })
  );
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${cvDatabaseExcelExport.buildFileName(date || null, status || null)}"`
  );
  res.send(Buffer.from(buffer));
});

// --- F. Referrals - candidates referred by someone else, filled in on the
// same public check-in form (routes/publicForms.js "Do you have any
// potential candidate to refer us" section) - a filtered view of the same
// cv_submissions table CV Database reads (mirrors how Interviews is a
// filtered view of the same `leads` table Leads itself reads), with its OWN
// permission key so it can be independently granted/hidden. Available to
// every ordinary HR/office login by default, same office-scoping as CV
// Database above (root admin sees everything, optionally filtered by
// ?city=; a restricted_admin is scoped to its granted offices; HR only ever
// sees its own office). ------------------------------------------------

router.get('/referrals', requireSection('referrals'), (req, res) => {
  const { ok, scope } = resolveOfficeScopeFor(req, res);
  if (!ok) return;
  res.json({ referrals: cvSubmissions.listReferrals({ city: scope, createdAfter: req.adminHistoryCutoff }) });
});

// A single candidate's row - HR can only touch their own office's
// candidates, exactly like /leads/:id/interview-done above (a
// restricted_admin can touch any candidate in ANY of their permitted
// offices; root admin can touch any). A submission with no city at all
// (candidate left it blank on the form) is only reachable by root admin,
// same as how a null-scoped leads row would behave.
function canTouchCvSubmission(req, submissionCity) {
  if (req.adminRole === 'office') return submissionCity === req.adminOffice;
  if (req.adminRole === 'restricted_admin') return submissionCity && req.adminOffices.includes(submissionCity);
  return true;
}

router.patch('/cv-submissions/:id', requireSection('cvdatabase'), (req, res) => {
  const existing = db.prepare('SELECT city FROM cv_submissions WHERE id = ?').get(req.params.id);
  if (!existing || !canTouchCvSubmission(req, existing.city)) {
    return res.status(404).json({ error: 'Submission not found.' });
  }
  const patch = { ...(req.body || {}) };
  // Office scoping matches `city` by exact string, so an edited city must be
  // a real office (normalized to its canonical spelling) - a typo like
  // "lahore " would otherwise hide the row from every office - and the
  // caller must be allowed to touch the destination office too.
  if ('city' in patch) {
    const wanted = typeof patch.city === 'string' ? patch.city.trim().toLowerCase() : '';
    const office = db.prepare('SELECT city FROM offices').all().find((o) => o.city.toLowerCase() === wanted);
    if (!office) return res.status(400).json({ error: 'city must be one of the configured offices.' });
    if (!canTouchCvSubmission(req, office.city)) {
      return res.status(403).json({ error: 'You do not have access to this office.' });
    }
    patch.city = office.city;
  }
  try {
    const updated = cvSubmissions.updateSubmission(Number(req.params.id), patch);
    res.json({ submission: updated });
  } catch (err) {
    const status = err.message === 'Submission not found.' ? 404 : 400;
    res.status(status).json({ error: err.message });
  }
});

router.delete('/cv-submissions/:id', requireSection('cvdatabase'), (req, res) => {
  const existing = db.prepare('SELECT city FROM cv_submissions WHERE id = ?').get(req.params.id);
  if (!existing || !canTouchCvSubmission(req, existing.city)) {
    return res.status(404).json({ error: 'Submission not found.' });
  }
  try {
    cvSubmissions.deleteSubmission(Number(req.params.id));
    res.json({ ok: true });
  } catch (err) {
    res.status(404).json({ error: err.message });
  }
});

// --- G. Interview Evaluation Form - digitizes the real paper "INTERVIEW
// EVALUATION FORM" HR fills out during a candidate's interview (see
// services/interviewEvaluations.js). One row per CV Database candidate.
// Its own independently-grantable permission ('evaluation'), same office-
// scoping pattern as CV Database (an office login only ever sees/edits its
// own office's candidates). Per explicit instruction, the interviewer picks
// THEMSELVES first (GET .../slot below), then the candidate - that's what
// decides whether they land in the "first" or "second" interviewer slot on
// that candidate's form. ---------------------------------------------------

// hasEvaluation on each candidate (per explicit instruction) is what lets
// the dropdown badge "New"/"Done" and sort not-yet-evaluated candidates
// first - see interviewEvaluations.listEvaluatedCvSubmissionIds.
router.get('/interview-evaluations/candidates', requireSection('evaluation'), (req, res) => {
  const { ok, scope } = resolveOfficeScopeFor(req, res);
  if (!ok) return;
  const evaluatedIds = interviewEvaluations.listEvaluatedCvSubmissionIds();
  const candidates = cvSubmissions
    .listSubmissions({ city: scope, createdAfter: req.adminHistoryCutoff })
    .map((c) => ({ ...c, hasEvaluation: evaluatedIds.has(c.id) }));
  res.json({ candidates });
});

router.get('/interview-evaluations/:cvSubmissionId', requireSection('evaluation'), (req, res) => {
  const submissions = cvSubmissions.listSubmissions({});
  const submission = submissions.find((s) => s.id === Number(req.params.cvSubmissionId));
  if (!submission || !canTouchCvSubmission(req, submission.city)) {
    return res.status(404).json({ error: 'Candidate not found.' });
  }
  res.json({ submission, evaluation: interviewEvaluations.getEvaluation(submission.id) });
});

router.put('/interview-evaluations/:cvSubmissionId', requireSection('evaluation'), (req, res) => {
  const submission = db.prepare('SELECT city FROM cv_submissions WHERE id = ?').get(req.params.cvSubmissionId);
  if (!submission || !canTouchCvSubmission(req, submission.city)) {
    return res.status(404).json({ error: 'Candidate not found.' });
  }
  try {
    const evaluation = interviewEvaluations.saveEvaluation(Number(req.params.cvSubmissionId), req.body || {});
    res.json({ evaluation });
  } catch (err) {
    // 409 = optional expectedUpdatedAt no longer matches (concurrent save).
    res.status(err.status === 409 ? 409 : 400).json({ error: err.message });
  }
});

router.get('/interview-evaluations/:cvSubmissionId/export', requireSection('evaluation'), async (req, res) => {
  const submissions = cvSubmissions.listSubmissions({});
  const submission = submissions.find((s) => s.id === Number(req.params.cvSubmissionId));
  if (!submission || !canTouchCvSubmission(req, submission.city)) {
    return res.status(404).json({ error: 'Candidate not found.' });
  }
  const evaluation = interviewEvaluations.getEvaluation(submission.id);
  const buffer = await interviewEvaluationExcelExport.buildCandidateWorkbook(submission, evaluation);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${interviewEvaluationExcelExport.buildFileName(submission)}"`);
  res.send(Buffer.from(buffer));
});

// "Select several, download one-by-one" (per explicit instruction) - a
// single .zip containing one fully separate, printable .xlsx per selected
// candidate (same shape as the single-candidate export above), so each
// still prints as its own segregated form for that candidate's physical
// file rather than one combined sheet.
router.post('/interview-evaluations/export-bulk', requireSection('evaluation'), async (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Number.isFinite) : [];
  if (ids.length === 0) return res.status(400).json({ error: 'ids must be a non-empty array.' });

  const allSubmissions = cvSubmissions.listSubmissions({});
  const entries = [];
  for (const id of ids) {
    const submission = allSubmissions.find((s) => s.id === id);
    if (!submission || !canTouchCvSubmission(req, submission.city)) continue;
    entries.push({ submission, evaluation: interviewEvaluations.getEvaluation(id) });
  }
  if (entries.length === 0) return res.status(404).json({ error: 'No accessible candidates in that selection.' });

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', 'attachment; filename="Interview_Evaluations.zip"');
  try {
    await interviewEvaluationExcelExport.streamBulkZip(entries, res);
  } catch (err) {
    // The headers (and possibly some zip bytes) may already be flushed by
    // the time a mid-stream error happens, so a fresh res.status().json()
    // isn't always possible - the real fix either way is to always end the
    // response, since an unhandled rejection here previously left the
    // request hanging forever with no response ever sent (a real bug found
    // while testing this route).
    console.error('[admin] interview-evaluations export-bulk failed:', err.message);
    if (!res.headersSent) res.status(500).json({ error: 'Failed to build the zip file.' });
    else res.end();
  }
});

// --- Learning Center: questions the bot couldn't answer, and admin-taught
// FAQs it now answers directly from (see services/learning.js + llm.js) ----

router.get('/learning/unanswered', requireAdminSection('learning'), (req, res) => {
  const status = req.query.status || 'open';
  res.json({ questions: learning.listUnanswered({ status }) });
});

router.post('/learning/unanswered/:id/dismiss', requireAdminSection('learning'), (req, res) => {
  learning.dismissUnanswered(Number(req.params.id));
  res.json({ ok: true });
});

// Teaching the bot an answer is always this explicit admin action - marks
// the source question resolved (if one was given) and adds the Q&A pair so
// future candidates get answered directly, without a human in the loop
// each time.
router.post('/learning/faqs', requireAdminSection('learning'), (req, res) => {
  const { question, answer, resolveQuestionId } = req.body || {};
  if (!question || !answer) {
    return res.status(400).json({ error: 'Both question and answer are required.' });
  }
  const faq = learning.addFaq({ question, answer });
  if (resolveQuestionId) learning.resolveUnanswered(Number(resolveQuestionId));
  res.json(faq);
});

router.get('/learning/faqs', requireAdminSection('learning'), (req, res) => {
  res.json({ faqs: learning.listFaqs() });
});

router.delete('/learning/faqs/:id', requireAdminSection('learning'), (req, res) => {
  learning.deleteFaq(Number(req.params.id));
  res.json({ ok: true });
});

// ============================================================================
// Microsoft Teams attendance sync - reads each mapped department channel and
// turns "who's late/absent today" messages into tardy classifications
// automatically (see services/teamsSync.js, docs/TEAMS_SYNC_SETUP.md for the
// one-time Azure AD app registration this depends on). Gated on 'teamsSync' -
// a root-only Admin Settings section, grantable to specific IT staff via
// Assign Roles, same pattern as 'tardySync' (see App.jsx ADMIN_SETTINGS_KEYS).
// ============================================================================

// Credentials (Tenant/Client id + secret) are root-admin-only to view/set -
// same sensitivity tier as the Google service account/webhook secrets
// elsewhere in this file. Never returns the real secret, only whether one is
// already on file - matches maskToken's pattern for every other stored
// credential in this app.
router.get('/teams-sync/config', requireAdmin, (req, res) => {
  const cfg = graphAuth.getConfig();
  res.json({ tenantId: cfg.tenantId || '', clientId: cfg.clientId || '', hasSecret: !!cfg.clientSecret, enabled: cfg.enabled });
});

router.put('/teams-sync/config', requireAdmin, (req, res) => {
  const { tenantId, clientId, clientSecret, enabled } = req.body || {};
  graphAuth.setConfig({ tenantId, clientId, clientSecret, enabled: !!enabled });
  res.json({ ok: true });
});

// Live Graph lookups so whoever sets up a channel mapping picks it from a
// real dropdown instead of typing a Team/Channel GUID by hand.
router.get('/teams-sync/discover/teams', requireAdminSection('teamsSync'), async (req, res) => {
  try {
    res.json({ teams: await teamsSync.discoverTeams() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.get('/teams-sync/discover/channels', requireAdminSection('teamsSync'), async (req, res) => {
  const { teamId } = req.query;
  if (!teamId) return res.status(400).json({ error: 'teamId is required.' });
  try {
    res.json({ channels: await teamsSync.discoverChannels(teamId) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.get('/teams-sync/mappings', requireAdminSection('teamsSync'), (req, res) => {
  const scope = req.adminRole === 'office' ? req.adminOffice : req.adminRole === 'restricted_admin' ? req.adminOffices : null;
  res.json({ mappings: teamsSync.listMappings(scope) });
});

router.post('/teams-sync/mappings', requireAdminSection('teamsSync'), (req, res) => {
  const { teamId, teamName, channelId, channelName, office } = req.body || {};
  if (!teamId || !channelId || !office) {
    return res.status(400).json({ error: 'teamId, channelId, and office are required.' });
  }
  if (req.adminRole === 'office' && office !== req.adminOffice) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  if (req.adminRole === 'restricted_admin' && !req.adminOffices.includes(office)) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  teamsSync.addMapping({ teamId, teamName, channelId, channelName, office });
  res.json({ ok: true });
});

router.delete('/teams-sync/mappings/:channelId', requireAdminSection('teamsSync'), (req, res) => {
  const existing = teamsSync.listMappings(null).find((m) => m.channelId === req.params.channelId);
  if (!existing) return res.status(404).json({ error: 'Mapping not found.' });
  if (req.adminRole === 'office' && existing.office !== req.adminOffice) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  if (req.adminRole === 'restricted_admin' && !req.adminOffices.includes(existing.office)) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  teamsSync.removeMapping(req.params.channelId);
  res.json({ ok: true });
});

// Manual "Sync Now" - always polls EVERY mapped channel across every office
// (a single Azure AD app/token covers the whole tenant, there's no per-office
// split to scope this to), same as clicking it is a company-wide action.
router.post('/teams-sync/sync-now', requireAdminSection('teamsSync'), async (req, res) => {
  try {
    const result = await teamsSync.runSync();
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Fallback for when the Graph API route isn't set up yet (no tenant admin
// available to grant consent - see services/teamsSync.js parseManualMessage)
// - copy-paste the exact text of a department's Teams message here instead.
// Goes through the exact same AI parse -> match -> apply/queue pipeline as a
// real auto-synced message, so accuracy is identical either way.
router.post('/teams-sync/parse-manual', requireAdminSection('teamsSync'), async (req, res) => {
  const { office, text, messageDate } = req.body || {};
  if (!office) return res.status(400).json({ error: 'office is required.' });
  if (req.adminRole === 'office' && office !== req.adminOffice) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  if (req.adminRole === 'restricted_admin' && !req.adminOffices.includes(office)) {
    return res.status(403).json({ error: 'You do not have access to this office.' });
  }
  try {
    const result = await teamsSync.parseManualMessage({ office, text, messageDate, submittedBy: req.adminUsername || 'admin' });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.get('/teams-sync/sync-health', requireAdminSection('teamsSync'), (req, res) => {
  res.json({ runs: teamsSync.getRecentSyncRuns() });
});

router.get('/teams-sync/reviews', requireAdminSection('teamsSync'), (req, res) => {
  const scope = req.adminRole === 'office' ? req.adminOffice : req.adminRole === 'restricted_admin' ? req.adminOffices : null;
  res.json({ reviews: teamsSync.listPendingReviews(scope) });
});

// Resolve/dismiss act on one review's office - same per-office 403 as the
// mapping routes above, checked against the review row itself.
function assertReviewOfficeAllowed(req, res) {
  const office = teamsSync.getReviewOffice(Number(req.params.id));
  if (office === null) {
    res.status(404).json({ error: 'Review item not found.' });
    return false;
  }
  if (req.adminRole === 'restricted_admin' && !req.adminOffices.includes(office)) {
    res.status(403).json({ error: 'You do not have access to this office.' });
    return false;
  }
  return true;
}

router.post('/teams-sync/reviews/:id/resolve', requireAdminSection('teamsSync'), (req, res) => {
  if (!assertReviewOfficeAllowed(req, res)) return;
  const { employeeId, employeeName, workDate, classification } = req.body || {};
  try {
    teamsSync.resolveReview(Number(req.params.id), { employeeId, employeeName, workDate, classification });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/teams-sync/reviews/:id/dismiss', requireAdminSection('teamsSync'), (req, res) => {
  if (!assertReviewOfficeAllowed(req, res)) return;
  teamsSync.dismissReview(Number(req.params.id));
  res.json({ ok: true });
});

// --- Message logs (debugging aid, Section 7) - root-admin-only; not part of
// the grantable permissions system since it's a raw internal debugging tool,
// not a dashboard "section" any custom account should need. --------------

router.get('/logs', requireAdmin, (req, res) => {
  const { office, phone, limit } = req.query;
  let query = 'SELECT * FROM message_logs';
  const clauses = [];
  const params = [];
  if (office) {
    clauses.push('office = ?');
    params.push(office);
  }
  if (phone) {
    clauses.push('phone = ?');
    params.push(phone);
  }
  if (clauses.length) query += ' WHERE ' + clauses.join(' AND ');
  query += ' ORDER BY ts DESC LIMIT ?';
  params.push(Math.min(Number(limit) || 200, 1000));

  const rows = db.prepare(query).all(...params);
  res.json({ logs: rows });
});

module.exports = router;
