// HTTP-level coverage for POST /api/tardy-sync/ingest - the ONLY entry point
// the local per-office sync agent talks to. Covers the auth model (a
// per-office secret key, not an HR login) and the actual ingest behavior.

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-tardysync-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;
process.env.GROQ_API_KEY = '';

const express = require('express');
const { db } = require('../src/db');
const tardySyncRouter = require('../src/routes/tardySync');
const tardyService = require('../src/services/tardyService');

const app = express();
app.use(express.json());
app.use('/api/tardy-sync', tardySyncRouter);

let server;
let baseUrl;

test.before(async () => {
  server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  try {
    fs.unlinkSync(tmpDbPath);
    fs.unlinkSync(`${tmpDbPath}-wal`);
    fs.unlinkSync(`${tmpDbPath}-shm`);
  } catch {
    /* best effort cleanup */
  }
});

function fsdKey() {
  return db.prepare('SELECT tardy_sync_api_key FROM offices WHERE city = ?').get('Faisalabad').tardy_sync_api_key;
}

async function post(body, key) {
  const res = await fetch(`${baseUrl}/api/tardy-sync/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(key ? { 'X-Office-Sync-Key': key } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

test('a request with no sync key is rejected with 400', async () => {
  const res = await post({ office: 'Faisalabad', records: [] }, null);
  assert.equal(res.status, 400);
});

test('a request with the WRONG sync key is rejected with 401', async () => {
  const res = await post({ office: 'Faisalabad', records: [] }, 'totally-wrong-key');
  assert.equal(res.status, 401);
});

test('a request for an unknown office is rejected with 401, even with some key', async () => {
  const res = await post({ office: 'Nowhereville', records: [] }, 'anything');
  assert.equal(res.status, 401);
});

test('the REAL sync key for Faisalabad cannot be used to push data claiming to be a different office', async () => {
  const res = await post({ office: 'Lahore', records: [] }, fsdKey());
  assert.equal(res.status, 401, "Faisalabad's key must not authenticate a Lahore-labeled push");
});

test('a valid push ingests every record and records a sync run', async () => {
  const res = await post(
    {
      office: 'Faisalabad',
      records: [
        { employeeId: 'E001', employeeName: 'Ali Khan', workDate: '2026-08-03', scheduledStartMinutes: 900, actualPunchMinutes: 920 },
        { employeeId: 'E002', employeeName: 'Sana', workDate: '2026-08-03', scheduledStartMinutes: 900, actualPunchMinutes: null },
      ],
      errors: [],
    },
    fsdKey()
  );
  assert.equal(res.status, 200);
  assert.equal(res.body.recordsSynced, 2);
  assert.equal(res.body.rejected, 0);

  const rows = db.prepare('SELECT * FROM tardy_daily_records WHERE office = ?').all('Faisalabad');
  assert.equal(rows.length, 2);

  const runs = db.prepare('SELECT * FROM tardy_sync_runs WHERE office = ?').all('Faisalabad');
  assert.equal(runs.length, 1);
  assert.equal(runs[0].records_synced, 2);
});

test('a record missing employeeId/workDate is rejected individually, without failing the whole batch', async () => {
  const res = await post(
    {
      office: 'Faisalabad',
      records: [
        { employeeId: 'E003', workDate: '2026-08-04', scheduledStartMinutes: 900, actualPunchMinutes: 900 },
        { employeeName: 'No ID Given', workDate: '2026-08-04' }, // missing employeeId
      ],
    },
    fsdKey()
  );
  assert.equal(res.status, 200);
  assert.equal(res.body.recordsSynced, 1);
  assert.equal(res.body.rejected, 1);
});

test('the agent-reported errors array (unresolved gaps) is stored on the sync run', async () => {
  await post(
    {
      office: 'Lahore',
      records: [],
      errors: [{ date: '2026-08-05', employeeId: 'E010', message: 'TimeNet.db locked after 3 retries' }],
    },
    db.prepare('SELECT tardy_sync_api_key FROM offices WHERE city = ?').get('Lahore').tardy_sync_api_key
  );

  const run = db.prepare('SELECT * FROM tardy_sync_runs WHERE office = ? ORDER BY id DESC LIMIT 1').get('Lahore');
  const errors = JSON.parse(run.errors);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /locked/);
});

test('re-ingesting the SAME (office, employee, date) via the route is idempotent - no duplicate rows', async () => {
  await post(
    { office: 'Islamabad', records: [{ employeeId: 'E020', workDate: '2026-08-06', scheduledStartMinutes: 885, actualPunchMinutes: 900 }] },
    db.prepare('SELECT tardy_sync_api_key FROM offices WHERE city = ?').get('Islamabad').tardy_sync_api_key
  );
  await post(
    { office: 'Islamabad', records: [{ employeeId: 'E020', workDate: '2026-08-06', scheduledStartMinutes: 885, actualPunchMinutes: 900 }] },
    db.prepare('SELECT tardy_sync_api_key FROM offices WHERE city = ?').get('Islamabad').tardy_sync_api_key
  );

  const rows = db.prepare('SELECT * FROM tardy_daily_records WHERE office = ? AND employee_id = ? AND work_date = ?')
    .all('Islamabad', 'E020', '2026-08-06');
  assert.equal(rows.length, 1);
});

// --- GET /should-sync-now - the "Sync Now" button's poll target -----------

async function shouldSyncNow(office, key) {
  const res = await fetch(`${baseUrl}/api/tardy-sync/should-sync-now?office=${encodeURIComponent(office)}`, {
    headers: key ? { 'X-Office-Sync-Key': key } : {},
  });
  return { status: res.status, body: await res.json() };
}

test('should-sync-now requires the office sync key too, via query string this time', async () => {
  const res = await shouldSyncNow('Faisalabad', null);
  assert.equal(res.status, 400);
});

test('should-sync-now is false when nothing has been requested', async () => {
  const res = await shouldSyncNow('Lahore', db.prepare('SELECT tardy_sync_api_key FROM offices WHERE city = ?').get('Lahore').tardy_sync_api_key);
  assert.equal(res.status, 200);
  assert.equal(res.body.shouldSyncNow, false);
});

test('should-sync-now becomes true after tardyService.requestSyncNow, and false again after a fresh /ingest lands', async () => {
  const key = db.prepare('SELECT tardy_sync_api_key FROM offices WHERE city = ?').get('Faisalabad').tardy_sync_api_key;

  tardyService.requestSyncNow('Faisalabad');
  const triggered = await shouldSyncNow('Faisalabad', key);
  assert.equal(triggered.body.shouldSyncNow, true);

  await post({ office: 'Faisalabad', records: [] }, key);
  const resolved = await shouldSyncNow('Faisalabad', key);
  assert.equal(resolved.body.shouldSyncNow, false, 'a fresh sync run after the trigger must resolve it, with no separate clear call');
});

test('should-sync-now is per-office - requesting Islamabad does not trigger Faisalabad', async () => {
  tardyService.requestSyncNow('Islamabad');
  const faisalabadKey = db.prepare('SELECT tardy_sync_api_key FROM offices WHERE city = ?').get('Faisalabad').tardy_sync_api_key;
  const res = await shouldSyncNow('Faisalabad', faisalabadKey);
  assert.equal(res.body.shouldSyncNow, false);
});

// --- POST /pair - office-PC bootstrap via a short-lived one-time code -----

function issuePairingCode(office, { expired = false } = {}) {
  const code = 'ABCD1234';
  const expiresAt = expired ? Date.now() - 1000 : Date.now() + 15 * 60 * 1000;
  db.prepare('UPDATE offices SET tardy_sync_setup_code = ?, tardy_sync_setup_code_expires_at = ? WHERE city = ?').run(code, expiresAt, office);
  return code;
}

async function pair(body) {
  const res = await fetch(`${baseUrl}/api/tardy-sync/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

test('pair: office and setupCode are both required', async () => {
  const res = await pair({ office: 'Faisalabad' });
  assert.equal(res.status, 400);
});

test('pair: a valid, unexpired code exchanges for the real key', async () => {
  const code = issuePairingCode('Faisalabad');
  const res = await pair({ office: 'Faisalabad', setupCode: code });
  assert.equal(res.status, 200);
  assert.equal(res.body.office, 'Faisalabad');
  assert.equal(res.body.syncApiKey, fsdKey());
});

test('pair: the code is single-use - a second attempt with the same code fails', async () => {
  const code = issuePairingCode('Faisalabad');
  const first = await pair({ office: 'Faisalabad', setupCode: code });
  assert.equal(first.status, 200);

  const second = await pair({ office: 'Faisalabad', setupCode: code });
  assert.equal(second.status, 401);
});

test('pair: dashes/spaces and case in the pasted code are ignored', async () => {
  const code = issuePairingCode('Faisalabad'); // stored as "ABCD1234"
  const res = await pair({ office: 'Faisalabad', setupCode: 'abcd-1234' });
  assert.equal(res.status, 200);
});

test('pair: a wrong code is rejected with 401', async () => {
  issuePairingCode('Faisalabad');
  const res = await pair({ office: 'Faisalabad', setupCode: 'WRONGCODE' });
  assert.equal(res.status, 401);
});

test('pair: an expired code is rejected with 401', async () => {
  const code = issuePairingCode('Faisalabad', { expired: true });
  const res = await pair({ office: 'Faisalabad', setupCode: code });
  assert.equal(res.status, 401);
});

test('pair: a code issued for one office cannot be used to pair a different office', async () => {
  const code = issuePairingCode('Faisalabad');
  const res = await pair({ office: 'Lahore', setupCode: code });
  assert.equal(res.status, 401);
});

test('pair: an office with no pairing code issued yet is rejected, not silently paired', async () => {
  db.prepare('UPDATE offices SET tardy_sync_setup_code = NULL, tardy_sync_setup_code_expires_at = NULL WHERE city = ?').run('Islamabad');
  const res = await pair({ office: 'Islamabad', setupCode: 'ANYTHING1' });
  assert.equal(res.status, 401);
});
