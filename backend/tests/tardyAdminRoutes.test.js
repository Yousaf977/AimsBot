// HTTP-level coverage for the Tardy Points Policy's HR-facing routes -
// GET /tardy/summary, GET /tardy/export, PATCH /tardy/flag, and the office
// sync-key visibility/regeneration - all reusing the SAME office-scoping
// machinery (requireSection/resolveOfficeScopeFor) every other feature in
// this file already uses, so this mostly re-confirms that reuse actually
// works correctly for a brand new section key ('tardy').

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-tardyadmin-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;
process.env.GROQ_API_KEY = '';
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'admin-pw-for-tardy-test';

const express = require('express');
const { db } = require('../src/db');
const hrUsers = require('../src/services/hrUsers');
const adminUsers = require('../src/services/adminUsers');
const tardyService = require('../src/services/tardyService');
const { adminAuth } = require('../src/routes/adminAuth');
const adminRouter = require('../src/routes/admin');

hrUsers.createUser({ username: 'faisalabad_hr', password: 'fsd-pass-123', office: 'Faisalabad' });
hrUsers.createUser({ username: 'lahore_hr', password: 'lhr-pass-456', office: 'Lahore' });
adminUsers.createUser({ username: 'no_tardy_admin', password: 'pw-no-tardy', permissions: ['leads'], offices: ['Faisalabad'] });
adminUsers.createUser({ username: 'multi_office_admin', password: 'pw-multi', permissions: ['tardy'], offices: ['Faisalabad', 'Lahore'] });

tardyService.upsertDailyRecord('Faisalabad', { employeeId: 'E001', employeeName: 'Ali Khan', workDate: '2026-08-03', scheduledStartMinutes: 900, actualPunchMinutes: 935 }); // 35 min late -> 4 pts
tardyService.upsertDailyRecord('Lahore', { employeeId: 'E050', employeeName: 'Zara', workDate: '2026-08-03', scheduledStartMinutes: 885, actualPunchMinutes: 886 }); // 1 min late -> 1 pt

const app = express();
app.use(express.json());
app.use('/api/admin', adminAuth, adminRouter);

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

function authHeader(user, pass) {
  return { Authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}` };
}
async function get(path, creds) {
  const res = await fetch(`${baseUrl}${path}`, { headers: authHeader(...creds) });
  return { status: res.status, body: res.headers.get('content-type')?.includes('json') ? await res.json() : await res.arrayBuffer() };
}
async function patch(path, creds, body) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'PATCH',
    headers: { ...authHeader(...creds), 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  return { status: res.status, body: await res.json() };
}
async function post(path, creds, body) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { ...authHeader(...creds), 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  return { status: res.status, body: await res.json() };
}
async function del(path, creds, body) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'DELETE',
    headers: { ...authHeader(...creds), 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  return { status: res.status, body: await res.json() };
}

test('HR sees the "tardy" section automatically, same as leads/interviews (unrestricted by default)', async () => {
  const res = await get('/api/admin/tardy/summary?month=2026-08', ['faisalabad_hr', 'fsd-pass-123']);
  assert.equal(res.status, 200);
  assert.ok(res.body.summary.some((s) => s.employeeId === 'E001'));
});

test('HR only ever sees their own office\'s tardy summary, never another office\'s', async () => {
  const res = await get('/api/admin/tardy/summary?month=2026-08', ['faisalabad_hr', 'fsd-pass-123']);
  assert.ok(!res.body.summary.some((s) => s.employeeId === 'E050'), "Faisalabad HR must never see Lahore's E050");
});

test('HR cannot bypass their office lock by passing ?city=OtherOffice - the query param is ignored for office-role accounts', async () => {
  const res = await get('/api/admin/tardy/summary?month=2026-08&city=Lahore', ['faisalabad_hr', 'fsd-pass-123']);
  assert.equal(res.status, 200);
  assert.ok(!res.body.summary.some((s) => s.employeeId === 'E050'), 'passing ?city=Lahore must NOT let Faisalabad HR see Lahore data');
  assert.ok(res.body.summary.some((s) => s.employeeId === 'E001'), 'still sees their own office\'s real data, not an empty result');
});

test('HR cannot pull ANOTHER office\'s sync health by passing ?city=OtherOffice', async () => {
  tardyService.recordSyncRun('Lahore', { recordsSynced: 3, errors: [{ date: '2026-08-03', employeeId: 'E050', message: 'locked' }] });
  const res = await get('/api/admin/tardy/sync-health?city=Lahore', ['faisalabad_hr', 'fsd-pass-123']);
  assert.equal(res.status, 200);
  assert.ok(!res.body.runs.some((r) => r.office === 'Lahore'), 'passing ?city=Lahore must NOT surface Lahore\'s sync runs to Faisalabad HR');
});

test('HR cannot download ANOTHER office\'s Excel export by passing ?city=OtherOffice - the filename still names their own office', async () => {
  const res = await fetch(`${baseUrl}/api/admin/tardy/export?month=2026-08&city=Lahore`, { headers: authHeader('faisalabad_hr', 'fsd-pass-123') });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition'), /Tardy_Report_Faisalabad_2026-08\.xlsx/, 'export must still be labeled Faisalabad, not Lahore');
});

test('a restricted_admin without the "tardy" permission gets 403', async () => {
  const res = await get('/api/admin/tardy/summary?month=2026-08', ['no_tardy_admin', 'pw-no-tardy']);
  assert.equal(res.status, 403);
});

test('a restricted_admin WITH "tardy" sees only its permitted offices, combined', async () => {
  const res = await get('/api/admin/tardy/summary?month=2026-08', ['multi_office_admin', 'pw-multi']);
  assert.equal(res.status, 200);
  assert.ok(res.body.summary.some((s) => s.employeeId === 'E001'));
  assert.ok(res.body.summary.some((s) => s.employeeId === 'E050'));
});

test('GET /tardy/summary requires a valid month', async () => {
  const res = await get('/api/admin/tardy/summary?month=not-a-month', ['faisalabad_hr', 'fsd-pass-123']);
  assert.equal(res.status, 400);
});

test('GET /tardy/summary?month=X&month=Y combines both months into one row per employee', async () => {
  tardyService.upsertDailyRecord('Faisalabad', { employeeId: 'E900MM', employeeName: 'Multi Month Route', workDate: '2026-06-10', scheduledStartMinutes: 900, actualPunchMinutes: 910 });
  tardyService.upsertDailyRecord('Faisalabad', { employeeId: 'E900MM', employeeName: 'Multi Month Route', workDate: '2026-07-10', scheduledStartMinutes: 900, actualPunchMinutes: 925 });

  const res = await get('/api/admin/tardy/summary?month=2026-06&month=2026-07', ['faisalabad_hr', 'fsd-pass-123']);
  assert.equal(res.status, 200);
  const row = res.body.summary.find((s) => s.employeeId === 'E900MM');
  assert.ok(row, 'one combined row, not split by month');
  assert.equal(row.totalPoints, 3, '1 + 2 points combined across both months');
  assert.equal(row.days.filter((d) => !d.synthesizedAbsent).length, 2, 'two real punch days, auto-Absent working days excluded from this count');
});

test('GET /tardy/summary rejects a bad month if it appears ANYWHERE in a multi-month request', async () => {
  const res = await get('/api/admin/tardy/summary?month=2026-06&month=not-a-month', ['faisalabad_hr', 'fsd-pass-123']);
  assert.equal(res.status, 400);
});

test('GET /tardy/export returns a real xlsx file (starts with the ZIP/xlsx magic bytes) with the right filename', async () => {
  const res = await fetch(`${baseUrl}/api/admin/tardy/export?month=2026-08`, { headers: authHeader('faisalabad_hr', 'fsd-pass-123') });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition'), /Tardy_Report_Faisalabad_2026-08\.xlsx/);
  const buf = Buffer.from(await res.arrayBuffer());
  assert.equal(buf.slice(0, 2).toString(), 'PK'); // xlsx files are zip archives, start with PK
});

test('GET /tardy/export with multiple months produces one combined xlsx, filename spans both months', async () => {
  const res = await fetch(`${baseUrl}/api/admin/tardy/export?month=2026-06&month=2026-07`, { headers: authHeader('faisalabad_hr', 'fsd-pass-123') });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition'), /Tardy_Report_Faisalabad_2026-06_to_2026-07\.xlsx/);
  const buf = Buffer.from(await res.arrayBuffer());
  assert.equal(buf.slice(0, 2).toString(), 'PK');
});

test('PATCH /tardy/flag lets HR flag their own office\'s employee', async () => {
  const res = await patch('/api/admin/tardy/flag', ['faisalabad_hr', 'fsd-pass-123'], {
    office: 'Faisalabad', employeeId: 'E001', month: '2026-08', flagged: true, notes: 'Repeated pattern',
  });
  assert.equal(res.status, 200);

  const summary = (await get('/api/admin/tardy/summary?month=2026-08', ['faisalabad_hr', 'fsd-pass-123'])).body.summary;
  const e001 = summary.find((s) => s.employeeId === 'E001');
  assert.equal(e001.flaggedForReview, true);
  assert.equal(e001.notes, 'Repeated pattern');
});

test('PATCH /tardy/flag rejects HR trying to flag a DIFFERENT office\'s employee', async () => {
  const res = await patch('/api/admin/tardy/flag', ['faisalabad_hr', 'fsd-pass-123'], {
    office: 'Lahore', employeeId: 'E050', month: '2026-08', flagged: true,
  });
  assert.equal(res.status, 403);
});

test('DELETE /tardy/records lets HR delete their own office\'s employee\'s month, and it disappears from the summary', async () => {
  tardyService.upsertDailyRecord('Faisalabad', { employeeId: 'E060', employeeName: 'Delete Test', workDate: '2026-08-12', scheduledStartMinutes: 900, actualPunchMinutes: 910 });
  const before = (await get('/api/admin/tardy/summary?month=2026-08', ['faisalabad_hr', 'fsd-pass-123'])).body.summary;
  assert.ok(before.some((s) => s.employeeId === 'E060'));

  const res = await del('/api/admin/tardy/records', ['faisalabad_hr', 'fsd-pass-123'], { office: 'Faisalabad', employeeId: 'E060', month: '2026-08' });
  assert.equal(res.status, 200);
  assert.equal(res.body.deleted, 1);

  const after = (await get('/api/admin/tardy/summary?month=2026-08', ['faisalabad_hr', 'fsd-pass-123'])).body.summary;
  assert.ok(!after.some((s) => s.employeeId === 'E060'));
});

test('DELETE /tardy/records rejects HR deleting a DIFFERENT office\'s employee', async () => {
  const res = await del('/api/admin/tardy/records', ['faisalabad_hr', 'fsd-pass-123'], { office: 'Lahore', employeeId: 'E050', month: '2026-08' });
  assert.equal(res.status, 403);
});

test('DELETE /tardy/records requires office, employeeId, and month', async () => {
  const res = await del('/api/admin/tardy/records', ['faisalabad_hr', 'fsd-pass-123'], { office: 'Faisalabad' });
  assert.equal(res.status, 400);
});

test('DELETE /tardy/records accepts an array of months and removes the employee across all of them', async () => {
  tardyService.upsertDailyRecord('Faisalabad', { employeeId: 'E901MM', workDate: '2026-06-11', scheduledStartMinutes: 900, actualPunchMinutes: 900 });
  tardyService.upsertDailyRecord('Faisalabad', { employeeId: 'E901MM', workDate: '2026-07-11', scheduledStartMinutes: 900, actualPunchMinutes: 900 });

  const res = await del('/api/admin/tardy/records', ['faisalabad_hr', 'fsd-pass-123'], { office: 'Faisalabad', employeeId: 'E901MM', month: ['2026-06', '2026-07'] });
  assert.equal(res.status, 200);
  assert.equal(res.body.deleted, 2);

  const summary = (await get('/api/admin/tardy/summary?month=2026-06&month=2026-07', ['faisalabad_hr', 'fsd-pass-123'])).body.summary;
  assert.ok(!summary.some((s) => s.employeeId === 'E901MM'));
});

test('DELETE /tardy/records/all lets HR wipe their own office\'s whole month in one go', async () => {
  tardyService.upsertDailyRecord('Faisalabad', { employeeId: 'BULKR1', workDate: '2026-09-01', scheduledStartMinutes: 900, actualPunchMinutes: 900 });
  tardyService.upsertDailyRecord('Faisalabad', { employeeId: 'BULKR2', workDate: '2026-09-02', scheduledStartMinutes: 900, actualPunchMinutes: 900 });

  const res = await fetch(`${baseUrl}/api/admin/tardy/records/all?month=2026-09`, { method: 'DELETE', headers: authHeader('faisalabad_hr', 'fsd-pass-123') });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.deleted, 2);

  const summary = (await get('/api/admin/tardy/summary?month=2026-09', ['faisalabad_hr', 'fsd-pass-123'])).body.summary;
  assert.equal(summary.length, 0);
});

test('DELETE /tardy/records/all cannot bypass HR\'s office lock via ?city=OtherOffice - same as every other tardy route', async () => {
  tardyService.upsertDailyRecord('Lahore', { employeeId: 'BULKR3', workDate: '2026-09-03', scheduledStartMinutes: 900, actualPunchMinutes: 900 });

  const res = await fetch(`${baseUrl}/api/admin/tardy/records/all?month=2026-09&city=Lahore`, { method: 'DELETE', headers: authHeader('faisalabad_hr', 'fsd-pass-123') });
  assert.equal(res.status, 200); // request succeeds, but scoped to Faisalabad regardless of the query param

  const lahoreSummary = (await get('/api/admin/tardy/summary?month=2026-09', ['lahore_hr', 'lhr-pass-456'])).body.summary;
  assert.ok(lahoreSummary.some((s) => s.employeeId === 'BULKR3'), 'Lahore\'s record must survive - Faisalabad HR cannot reach it by passing ?city=Lahore');
});

test('DELETE /tardy/records/all requires a valid month', async () => {
  const res = await fetch(`${baseUrl}/api/admin/tardy/records/all?month=bad`, { method: 'DELETE', headers: authHeader('faisalabad_hr', 'fsd-pass-123') });
  assert.equal(res.status, 400);
});

test('DELETE /tardy/records/all with month=X&month=Y wipes every employee across both months', async () => {
  tardyService.upsertDailyRecord('Faisalabad', { employeeId: 'E902MM', workDate: '2026-06-12', scheduledStartMinutes: 900, actualPunchMinutes: 900 });
  tardyService.upsertDailyRecord('Faisalabad', { employeeId: 'E903MM', workDate: '2026-07-12', scheduledStartMinutes: 900, actualPunchMinutes: 900 });

  const res = await fetch(`${baseUrl}/api/admin/tardy/records/all?month=2026-06&month=2026-07`, { method: 'DELETE', headers: authHeader('faisalabad_hr', 'fsd-pass-123') });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.ok(body.deleted >= 2);

  const summary = (await get('/api/admin/tardy/summary?month=2026-06&month=2026-07', ['faisalabad_hr', 'fsd-pass-123'])).body.summary;
  assert.ok(!summary.some((s) => s.employeeId === 'E902MM' || s.employeeId === 'E903MM'));
});

test('POST /tardy/sync-now lets HR request an early sync for their own office', async () => {
  const res = await post('/api/admin/tardy/sync-now', ['faisalabad_hr', 'fsd-pass-123'], { office: 'Faisalabad' });
  assert.equal(res.status, 200);
  assert.equal(tardyService.shouldSyncNow('Faisalabad'), true);
});

test('POST /tardy/sync-now rejects HR requesting a DIFFERENT office\'s sync', async () => {
  const res = await post('/api/admin/tardy/sync-now', ['faisalabad_hr', 'fsd-pass-123'], { office: 'Lahore' });
  assert.equal(res.status, 403);
});

test('POST /tardy/sync-now requires an office', async () => {
  const res = await post('/api/admin/tardy/sync-now', ['faisalabad_hr', 'fsd-pass-123'], {});
  assert.equal(res.status, 400);
});

// --- POST /tardy/sync-from-file - browser-extracted records, HR-session auth ---

test('POST /tardy/sync-from-file lets HR push browser-extracted records for their own office, no sync key needed', async () => {
  const res = await post('/api/admin/tardy/sync-from-file', ['faisalabad_hr', 'fsd-pass-123'], {
    office: 'Faisalabad',
    records: [{ employeeId: 'E700', employeeName: 'Local File Guy', workDate: '2026-08-15', scheduledStartMinutes: 900, actualPunchMinutes: 920 }],
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.recordsSynced, 1);

  const summary = (await get('/api/admin/tardy/summary?month=2026-08', ['faisalabad_hr', 'fsd-pass-123'])).body.summary;
  const e700 = summary.find((s) => s.employeeId === 'E700');
  assert.equal(e700.totalPoints, 2, '20 min late -> 2 points');
});

test('POST /tardy/sync-from-file rejects HR pushing to a DIFFERENT office', async () => {
  const res = await post('/api/admin/tardy/sync-from-file', ['faisalabad_hr', 'fsd-pass-123'], {
    office: 'Lahore',
    records: [{ employeeId: 'E701', workDate: '2026-08-15', scheduledStartMinutes: 900, actualPunchMinutes: 900 }],
  });
  assert.equal(res.status, 403);
});

test('POST /tardy/sync-from-file requires an office, and rejects a non-array records field', async () => {
  const noOffice = await post('/api/admin/tardy/sync-from-file', ['faisalabad_hr', 'fsd-pass-123'], { records: [] });
  assert.equal(noOffice.status, 400);

  const badRecords = await post('/api/admin/tardy/sync-from-file', ['faisalabad_hr', 'fsd-pass-123'], { office: 'Faisalabad', records: 'not-an-array' });
  assert.equal(badRecords.status, 400);
});

test('POST /tardy/sync-from-file records a sync run, same as the agent-based /ingest route does', async () => {
  const runsBefore = tardyService.getRecentSyncRuns('Faisalabad').length;
  await post('/api/admin/tardy/sync-from-file', ['faisalabad_hr', 'fsd-pass-123'], {
    office: 'Faisalabad',
    records: [{ employeeId: 'E702', workDate: '2026-08-16', scheduledStartMinutes: 900, actualPunchMinutes: 900 }],
  });
  assert.equal(tardyService.getRecentSyncRuns('Faisalabad').length, runsBefore + 1);
});

test('POST /tardy/management-personnel: HR only sends an Employee ID - the name is auto-resolved from that employee\'s already-synced attendance data, and totals recompute retroactively', async () => {
  tardyService.upsertDailyRecord('Faisalabad', { employeeId: 'E900', employeeName: 'Manager Guy', workDate: '2026-08-10', scheduledStartMinutes: 900, actualPunchMinutes: 910 }); // 10 min under Agent -> 1pt
  const before = (await get('/api/admin/tardy/summary?month=2026-08', ['faisalabad_hr', 'fsd-pass-123'])).body.summary.find((s) => s.employeeId === 'E900');
  assert.equal(before.totalPoints, 1);

  // No employeeName sent at all - this is the real frontend usage now.
  const addRes = await post('/api/admin/tardy/management-personnel', ['faisalabad_hr', 'fsd-pass-123'], { office: 'Faisalabad', employeeId: 'E900' });
  assert.equal(addRes.status, 200);
  assert.equal(addRes.body.employeeName, 'Manager Guy', 'the name must be auto-matched from tardy_daily_records, not left blank');

  const after = (await get('/api/admin/tardy/summary?month=2026-08', ['faisalabad_hr', 'fsd-pass-123'])).body.summary.find((s) => s.employeeId === 'E900');
  assert.equal(after.totalPoints, 2, '25 min under the Management 2:45 PM start -> 2 points, applied retroactively');

  const list = (await get('/api/admin/tardy/management-personnel', ['faisalabad_hr', 'fsd-pass-123'])).body.managementPersonnel;
  assert.equal(list.find((p) => p.employeeId === 'E900').employeeName, 'Manager Guy');
});

test('POST /tardy/management-personnel: an Employee ID never synced yet gets added with no name, not an error - and the name fills in automatically once they ARE synced', async () => {
  const addRes = await post('/api/admin/tardy/management-personnel', ['faisalabad_hr', 'fsd-pass-123'], { office: 'Faisalabad', employeeId: 'E999' });
  assert.equal(addRes.status, 200);
  assert.equal(addRes.body.employeeName, null);

  let list = (await get('/api/admin/tardy/management-personnel', ['faisalabad_hr', 'fsd-pass-123'])).body.managementPersonnel;
  assert.equal(list.find((p) => p.employeeId === 'E999').employeeName, null);

  // Now a real sync arrives for them, with a name.
  tardyService.upsertDailyRecord('Faisalabad', { employeeId: 'E999', employeeName: 'Newly Synced Guy', workDate: '2026-08-11', scheduledStartMinutes: 900, actualPunchMinutes: 900 });

  list = (await get('/api/admin/tardy/management-personnel', ['faisalabad_hr', 'fsd-pass-123'])).body.managementPersonnel;
  assert.equal(list.find((p) => p.employeeId === 'E999').employeeName, 'Newly Synced Guy', 'the live-resolved name must reflect the fresh sync, with no separate re-save needed');
});

test('GET /tardy/management-personnel lists it back, office-scoped', async () => {
  const res = await get('/api/admin/tardy/management-personnel', ['faisalabad_hr', 'fsd-pass-123']);
  assert.equal(res.status, 200);
  assert.ok(res.body.managementPersonnel.some((p) => p.employeeId === 'E900'));
});

test('GET /tardy/management-personnel: Lahore HR never sees Faisalabad\'s entry, even by name/id guess', async () => {
  const res = await get('/api/admin/tardy/management-personnel', ['lahore_hr', 'lhr-pass-456']);
  assert.equal(res.status, 200);
  assert.ok(!res.body.managementPersonnel.some((p) => p.employeeId === 'E900'), "Lahore HR must never see Faisalabad's E900");
});

test('GET /tardy/management-personnel: Faisalabad HR cannot bypass their office lock by passing ?city=Lahore - the query param is ignored for office-role accounts, same as /tardy/summary', async () => {
  const res = await get('/api/admin/tardy/management-personnel?city=Lahore', ['faisalabad_hr', 'fsd-pass-123']);
  assert.equal(res.status, 200);
  assert.ok(!res.body.managementPersonnel.some((p) => p.office === 'Lahore'), 'passing ?city=Lahore must NOT surface Lahore\'s management personnel to Faisalabad HR');
  assert.ok(res.body.managementPersonnel.some((p) => p.employeeId === 'E900'), 'still sees their own office\'s real data, not an empty result');
});

test('POST /tardy/management-personnel rejects HR adding a DIFFERENT office\'s employee', async () => {
  const res = await post('/api/admin/tardy/management-personnel', ['faisalabad_hr', 'fsd-pass-123'], { office: 'Lahore', employeeId: 'E901' });
  assert.equal(res.status, 403);
});

test('DELETE /tardy/management-personnel removes it, and the summary reverts', async () => {
  const delRes = await del('/api/admin/tardy/management-personnel', ['faisalabad_hr', 'fsd-pass-123'], { office: 'Faisalabad', employeeId: 'E900' });
  assert.equal(delRes.status, 200);

  const reverted = (await get('/api/admin/tardy/summary?month=2026-08', ['faisalabad_hr', 'fsd-pass-123'])).body.summary.find((s) => s.employeeId === 'E900');
  assert.equal(reverted.totalPoints, 1);
});

test('DELETE /tardy/management-personnel rejects HR removing a DIFFERENT office\'s employee', async () => {
  const res = await del('/api/admin/tardy/management-personnel', ['faisalabad_hr', 'fsd-pass-123'], { office: 'Lahore', employeeId: 'E901' });
  assert.equal(res.status, 403);
});

// --- Day overrides ("rain day") ---

test('POST /tardy/day-overrides sets one, GET lists it back office-scoped, DELETE removes it', async () => {
  const setRes = await post('/api/admin/tardy/day-overrides', ['faisalabad_hr', 'fsd-pass-123'], {
    office: 'Faisalabad', workDate: '2026-08-23', graceUntilMinutes: 930, reason: 'Heavy rain',
  });
  assert.equal(setRes.status, 200);

  const listRes = await get('/api/admin/tardy/day-overrides?month=2026-08', ['faisalabad_hr', 'fsd-pass-123']);
  assert.equal(listRes.status, 200);
  assert.ok(listRes.body.dayOverrides.some((o) => o.workDate === '2026-08-23' && o.graceUntilMinutes === 930 && o.reason === 'Heavy rain'));

  const lahoreView = await get('/api/admin/tardy/day-overrides?month=2026-08', ['lahore_hr', 'lhr-pass-456']);
  assert.ok(!lahoreView.body.dayOverrides.some((o) => o.workDate === '2026-08-23'), 'Lahore HR must not see Faisalabad\'s override');

  const delRes = await del('/api/admin/tardy/day-overrides', ['faisalabad_hr', 'fsd-pass-123'], { office: 'Faisalabad', workDate: '2026-08-23' });
  assert.equal(delRes.status, 200);
  const afterDelete = await get('/api/admin/tardy/day-overrides?month=2026-08', ['faisalabad_hr', 'fsd-pass-123']);
  assert.ok(!afterDelete.body.dayOverrides.some((o) => o.workDate === '2026-08-23'));
});

test('POST /tardy/day-overrides validates workDate format and graceUntilMinutes range, and rejects a DIFFERENT office for HR', async () => {
  const badDate = await post('/api/admin/tardy/day-overrides', ['faisalabad_hr', 'fsd-pass-123'], {
    office: 'Faisalabad', workDate: 'not-a-date', graceUntilMinutes: 900,
  });
  assert.equal(badDate.status, 400);

  const badMinutes = await post('/api/admin/tardy/day-overrides', ['faisalabad_hr', 'fsd-pass-123'], {
    office: 'Faisalabad', workDate: '2026-08-23', graceUntilMinutes: 5000,
  });
  assert.equal(badMinutes.status, 400);

  const wrongOffice = await post('/api/admin/tardy/day-overrides', ['faisalabad_hr', 'fsd-pass-123'], {
    office: 'Lahore', workDate: '2026-08-23', graceUntilMinutes: 900,
  });
  assert.equal(wrongOffice.status, 403);
});

// --- Manual points override ---

test('POST /tardy/points-overrides sets one that the summary reflects, DELETE reverts it', async () => {
  const setRes = await post('/api/admin/tardy/points-overrides', ['faisalabad_hr', 'fsd-pass-123'], {
    office: 'Faisalabad', employeeId: 'E900', month: '2026-08', overridePoints: 0, reason: 'Corrected manually',
  });
  assert.equal(setRes.status, 200);

  const summary = (await get('/api/admin/tardy/summary?month=2026-08', ['faisalabad_hr', 'fsd-pass-123'])).body.summary.find((s) => s.employeeId === 'E900');
  assert.equal(summary.totalPoints, 0);
  assert.equal(summary.pointsOverridden, true);

  const delRes = await del('/api/admin/tardy/points-overrides', ['faisalabad_hr', 'fsd-pass-123'], { office: 'Faisalabad', employeeId: 'E900', month: '2026-08' });
  assert.equal(delRes.status, 200);
  const reverted = (await get('/api/admin/tardy/summary?month=2026-08', ['faisalabad_hr', 'fsd-pass-123'])).body.summary.find((s) => s.employeeId === 'E900');
  assert.equal(reverted.pointsOverridden, false);
});

test('POST /tardy/points-overrides validates month format and overridePoints, and rejects a DIFFERENT office for HR', async () => {
  const badMonth = await post('/api/admin/tardy/points-overrides', ['faisalabad_hr', 'fsd-pass-123'], {
    office: 'Faisalabad', employeeId: 'E900', month: 'not-a-month', overridePoints: 0,
  });
  assert.equal(badMonth.status, 400);

  const badPoints = await post('/api/admin/tardy/points-overrides', ['faisalabad_hr', 'fsd-pass-123'], {
    office: 'Faisalabad', employeeId: 'E900', month: '2026-08', overridePoints: -5,
  });
  assert.equal(badPoints.status, 400);

  const wrongOffice = await post('/api/admin/tardy/points-overrides', ['faisalabad_hr', 'fsd-pass-123'], {
    office: 'Lahore', employeeId: 'E900', month: '2026-08', overridePoints: 0,
  });
  assert.equal(wrongOffice.status, 403);
});

// --- Single-day manual override ---

test('POST /tardy/daily-points-overrides corrects one specific day that the summary reflects, DELETE reverts it', async () => {
  // E900 has a real synced late day at 2026-08-10 (1 pt) from the
  // Management Personnel test fixture above - reused here rather than
  // adding yet another employee.
  const before = (await get('/api/admin/tardy/summary?month=2026-08', ['faisalabad_hr', 'fsd-pass-123'])).body.summary.find((s) => s.employeeId === 'E900');
  const lateDay = before.lateDays.find((d) => d.workDate === '2026-08-10');
  assert.ok(lateDay, 'sanity check - this fixture is actually late on 2026-08-10');
  assert.equal(lateDay.dailyOverridden, false);

  const setRes = await post('/api/admin/tardy/daily-points-overrides', ['faisalabad_hr', 'fsd-pass-123'], {
    office: 'Faisalabad', employeeId: 'E900', workDate: '2026-08-10', overridePoints: 0, reason: 'Approved - traffic accident nearby',
  });
  assert.equal(setRes.status, 200);

  const after = (await get('/api/admin/tardy/summary?month=2026-08', ['faisalabad_hr', 'fsd-pass-123'])).body.summary.find((s) => s.employeeId === 'E900');
  assert.equal(after.totalPoints, before.totalPoints - lateDay.points, 'total points must drop by exactly what this one day\'s override removed');
  const overriddenDay = after.lateDays.find((d) => d.workDate === '2026-08-10');
  assert.equal(overriddenDay.points, 0);
  assert.equal(overriddenDay.dailyOverridden, true);
  assert.equal(overriddenDay.dailyOverrideReason, 'Approved - traffic accident nearby');

  const delRes = await del('/api/admin/tardy/daily-points-overrides', ['faisalabad_hr', 'fsd-pass-123'], { office: 'Faisalabad', employeeId: 'E900', workDate: '2026-08-10' });
  assert.equal(delRes.status, 200);
  const reverted = (await get('/api/admin/tardy/summary?month=2026-08', ['faisalabad_hr', 'fsd-pass-123'])).body.summary.find((s) => s.employeeId === 'E900');
  assert.equal(reverted.totalPoints, before.totalPoints, 'removing the override restores the original total');
  assert.equal(reverted.lateDays.find((d) => d.workDate === '2026-08-10').dailyOverridden, false);
});

test('POST /tardy/daily-points-overrides validates workDate format and overridePoints, and rejects a DIFFERENT office for HR', async () => {
  const badDate = await post('/api/admin/tardy/daily-points-overrides', ['faisalabad_hr', 'fsd-pass-123'], {
    office: 'Faisalabad', employeeId: 'E900', workDate: 'not-a-date', overridePoints: 0,
  });
  assert.equal(badDate.status, 400);

  const badPoints = await post('/api/admin/tardy/daily-points-overrides', ['faisalabad_hr', 'fsd-pass-123'], {
    office: 'Faisalabad', employeeId: 'E900', workDate: '2026-08-10', overridePoints: -5,
  });
  assert.equal(badPoints.status, 400);

  const wrongOffice = await post('/api/admin/tardy/daily-points-overrides', ['faisalabad_hr', 'fsd-pass-123'], {
    office: 'Lahore', employeeId: 'E900', workDate: '2026-08-10', overridePoints: 0,
  });
  assert.equal(wrongOffice.status, 403);
});

test('GET /offices includes a masked tardySyncApiKey, never the real value', async () => {
  const res = await get('/api/admin/offices', ['admin', 'admin-pw-for-tardy-test']);
  assert.equal(res.status, 200);
  const fsd = res.body.offices.find((o) => o.city === 'Faisalabad');
  assert.ok(fsd.tardySyncApiKey);
  const realKey = db.prepare('SELECT tardy_sync_api_key FROM offices WHERE city = ?').get('Faisalabad').tardy_sync_api_key;
  assert.notEqual(fsd.tardySyncApiKey, realKey, 'the masked value must not equal the real secret');
});

test('POST /offices/:city/tardy-sync-key/regenerate is root-admin-only', async () => {
  const hrAttempt = await fetch(`${baseUrl}/api/admin/offices/Faisalabad/tardy-sync-key/regenerate`, {
    method: 'POST',
    headers: authHeader('faisalabad_hr', 'fsd-pass-123'),
  });
  assert.equal(hrAttempt.status, 403);
});

test('POST /offices/:city/tardy-sync-key/regenerate issues a genuinely new key that invalidates the old one', async () => {
  const oldKey = db.prepare('SELECT tardy_sync_api_key FROM offices WHERE city = ?').get('Faisalabad').tardy_sync_api_key;

  const res = await fetch(`${baseUrl}/api/admin/offices/Faisalabad/tardy-sync-key/regenerate`, {
    method: 'POST',
    headers: authHeader('admin', 'admin-pw-for-tardy-test'),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.notEqual(body.tardySyncApiKey, oldKey);

  const newKeyInDb = db.prepare('SELECT tardy_sync_api_key FROM offices WHERE city = ?').get('Faisalabad').tardy_sync_api_key;
  assert.equal(newKeyInDb, body.tardySyncApiKey);
});

test('POST /offices/:city/tardy-sync-key/regenerate also issues a short-lived pairing code, stored server-side', async () => {
  const res = await fetch(`${baseUrl}/api/admin/offices/Faisalabad/tardy-sync-key/regenerate`, {
    method: 'POST',
    headers: authHeader('admin', 'admin-pw-for-tardy-test'),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.match(body.pairingCode, /^[0-9A-F]{8}$/, 'pairing code should be an 8-char uppercase hex string');
  assert.ok(body.pairingCodeExpiresAt > Date.now(), 'pairing code should expire in the future');

  const row = db.prepare('SELECT tardy_sync_setup_code, tardy_sync_setup_code_expires_at FROM offices WHERE city = ?').get('Faisalabad');
  assert.equal(row.tardy_sync_setup_code, body.pairingCode);
  assert.equal(row.tardy_sync_setup_code_expires_at, body.pairingCodeExpiresAt);
});
