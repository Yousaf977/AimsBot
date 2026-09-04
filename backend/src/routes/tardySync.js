// routes/tardySync.js - The ONLY entry point the local per-office sync agent
// talks to (see the separate aimstech-tardy-sync-agent project). Deliberately
// NOT mounted under /api/admin / adminAuth - this is machine-to-machine
// authentication (a per-office secret key), not an HR user session, so it
// gets its own small auth check instead of reusing requireSection/HR login.

const express = require('express');
const { db } = require('../db');
const tardyService = require('../services/tardyService');

const router = express.Router();

// Every request must name which office it's syncing for AND prove it with
// that office's own tardy_sync_api_key (auto-generated per office - see
// db/index.js migration, and routes/admin.js for where a root admin can
// view/regenerate it). Looked up fresh per request (not cached) so a
// regenerated key takes effect immediately, with no server restart needed.
function requireOfficeSyncKey(req, res, next) {
  // Body for POST /ingest, query string for the lightweight GET
  // /should-sync-now poll below - same office+key check either way.
  const office = req.body?.office || req.query?.office;
  const key = req.headers['x-office-sync-key'];
  if (!office || !key) {
    return res.status(400).json({ error: 'office (in body or query) and X-Office-Sync-Key (header) are both required.' });
  }
  const row = db.prepare('SELECT tardy_sync_api_key FROM offices WHERE city = ?').get(office);
  if (!row || !row.tardy_sync_api_key || row.tardy_sync_api_key !== key) {
    return res.status(401).json({ error: 'Invalid office or sync key.' });
  }
  req.tardyOffice = office;
  next();
}

// Body shape:
//   { office: "Faisalabad",
//     records: [{ employeeId, employeeName, workDate, scheduledStartMinutes, actualPunchMinutes }, ...],
//     errors: [{ date, employeeId, message }, ...] }   // optional - unresolved gaps this run (see requirement #4)
// `records` may be an empty array (e.g. a sync run where TimeNet.db was
// locked for the whole run) - still logs a sync run with 0 records synced
// plus whatever `errors` were reported, rather than being rejected.
router.post('/ingest', requireOfficeSyncKey, (req, res) => {
  const { records, errors } = req.body || {};
  if (records !== undefined && !Array.isArray(records)) {
    return res.status(400).json({ error: 'records must be an array if provided.' });
  }

  const { synced, rejected } = tardyService.ingestRecords(req.tardyOffice, records, errors);
  res.json({ ok: true, recordsSynced: synced, rejected: rejected.length });
});

// Lightweight poll target for the "Sync Now" dashboard button (see
// tardyService.js requestSyncNow/shouldSyncNow) - intended to be polled
// frequently (e.g. every 20-30s) by the agent's own loop, separate from its
// normal 15-minute sync cycle, so a manual click gets picked up soon without
// needing the agent to keep any extra open connection. No explicit "clear
// the flag" step is needed: shouldSyncNow is just "was a sync requested more
// recently than the last completed one," which naturally resolves itself
// the moment the agent's next real POST /ingest lands (see recordSyncRun).
router.get('/should-sync-now', requireOfficeSyncKey, (req, res) => {
  res.json({ shouldSyncNow: tardyService.shouldSyncNow(req.tardyOffice) });
});

// Deliberately NOT behind requireOfficeSyncKey - this IS the bootstrap that
// hands out the real key in the first place, so it can't require it. Trades
// a short-lived, single-use, office-scoped code (shown once on the admin
// dashboard after "Regenerate Tardy Sync Key") for the real key, so nobody
// ever has to copy-paste the long secret by hand - see pair.js in the
// tardy-sync-agent project, which calls this and writes the response
// straight into its own local .env.
//
// normalizeCode strips dashes/spaces and uppercases so it doesn't matter
// whether the code is copied as shown ("3F9A-7C2D") or typed without the
// dash - either matches the same stored value.
function normalizeCode(code) {
  return String(code || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
}

router.post('/pair', (req, res) => {
  const { office, setupCode } = req.body || {};
  if (!office || !setupCode) {
    return res.status(400).json({ error: 'office and setupCode are both required.' });
  }
  const row = db
    .prepare('SELECT tardy_sync_api_key, tardy_sync_setup_code, tardy_sync_setup_code_expires_at FROM offices WHERE city = ?')
    .get(office);

  const invalid = !row || !row.tardy_sync_setup_code || normalizeCode(row.tardy_sync_setup_code) !== normalizeCode(setupCode);
  const expired = row && row.tardy_sync_setup_code_expires_at && row.tardy_sync_setup_code_expires_at < Date.now();
  if (invalid || expired) {
    // Same generic message either way - never confirm/deny whether an
    // office name or code alone is "close" to correct.
    return res.status(401).json({ error: 'Invalid or expired pairing code. Generate a new one from the dashboard.' });
  }

  // Single-use: clear the code immediately on success so it can never be
  // replayed, even by the same caller, even within the 15-minute window.
  db.prepare('UPDATE offices SET tardy_sync_setup_code = NULL, tardy_sync_setup_code_expires_at = NULL WHERE city = ?').run(office);

  res.json({ ok: true, office, syncApiKey: row.tardy_sync_api_key });
});

module.exports = router;
