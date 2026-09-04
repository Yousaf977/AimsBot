// Covers the walk-in candidate check-in form: the entirely-public
// GET /apply/:city + POST /api/cv-submissions (routes/publicForms.js, no
// adminAuth at all - a candidate scanning the office QR code must never
// need to log in), and the office-scoped GET/PATCH/DELETE
// /admin/cv-submissions* routes - available to every ordinary HR/office
// login by default (same as Leads), scoped by the `city` each submission
// carries (set from the office's own QR code, not a candidate-picked
// dropdown - see publicForms.js) so one office's HR never sees another's.

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-cvsubmissions-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;
process.env.GROQ_API_KEY = '';
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'admin-pw-for-cv-test';

const express = require('express');
const ExcelJS = require('exceljs');
const { db } = require('../src/db');
const hrUsers = require('../src/services/hrUsers');
const adminUsers = require('../src/services/adminUsers');
const { adminAuth } = require('../src/routes/adminAuth');
const adminRouter = require('../src/routes/admin');
const publicFormsRouter = require('../src/routes/publicForms');

hrUsers.createUser({ username: 'faisalabad_hr', password: 'fsd-pass-123', office: 'Faisalabad' });
hrUsers.createUser({ username: 'lahore_hr', password: 'lhr-pass-123', office: 'Lahore' });
adminUsers.createUser({ username: 'cv_admin', password: 'pw-cv', permissions: ['cvdatabase'], offices: ['Faisalabad'] });
adminUsers.createUser({ username: 'no_cv_admin', password: 'pw-no-cv', permissions: ['leads'], offices: ['Faisalabad'] });
adminUsers.createUser({ username: 'referrals_admin', password: 'pw-referrals', permissions: ['referrals'], offices: ['Faisalabad'] });

const app = express();
app.use(express.json());
app.use(publicFormsRouter); // public, no auth - mounted the same way as server.js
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

function minimalSubmission(overrides = {}) {
  return {
    name: 'Test Candidate',
    phone: '03001234567',
    acknowledged: true,
    signatureName: 'Test Candidate',
    ...overrides,
  };
}

function postJson(path, body) {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('GET /apply is public - no auth needed - and returns the check-in form HTML', async () => {
  const res = await fetch(`${baseUrl}/apply`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /Aims Technologies/);
  assert.match(html, /Candidate Check-In|General Information Form/);
  assert.match(html, /<form/);
});

test('GET /apply/:city is public, pre-selects that one city, and 404s for an unknown office', async () => {
  const res = await fetch(`${baseUrl}/apply/Lahore`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /<option value="Lahore" selected>Lahore<\/option>/, 'the form pre-fills the office its own QR code points to');

  const unknown = await fetch(`${baseUrl}/apply/NotARealCity`);
  assert.equal(unknown.status, 404);
});

test('POST /api/cv-submissions is public - no auth header needed at all', async () => {
  const res = await postJson('/api/cv-submissions', minimalSubmission());
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(body.ok);
  assert.ok(body.id);
});

test('POST /api/cv-submissions rejects a submission missing name or phone', async () => {
  const noName = await postJson('/api/cv-submissions', minimalSubmission({ name: '' }));
  assert.equal(noName.status, 400);

  const noPhone = await postJson('/api/cv-submissions', minimalSubmission({ phone: '' }));
  assert.equal(noPhone.status, 400);
});

test('POST /api/cv-submissions rejects a submission missing the acknowledgement or signature', async () => {
  const noAck = await postJson('/api/cv-submissions', minimalSubmission({ acknowledged: false }));
  assert.equal(noAck.status, 400);

  const noSig = await postJson('/api/cv-submissions', minimalSubmission({ signatureName: '' }));
  assert.equal(noSig.status, 400);
});

test('POST /api/cv-submissions stores every field from the real General Information Form correctly', async () => {
  const form = minimalSubmission({
    name: 'Ayesha Khan',
    cnic: '12345-1234567-1',
    dateOfBirth: '2000-05-10',
    age: '25',
    gender: 'Female',
    phone: '03011234567',
    email: 'ayesha@example.com',
    employmentStatus: 'Student',
    studentInstituteDegree: 'GC University - BSc Computer Science',
    positionApplied: 'Business Sales Executive for UK Campaign',
    willingContract: 'yes',
    availableTimings: 'yes',
    chronicDisease: 'no',
    referralName: 'Bilal Ahmed',
    referralContact: '03027654321',
    signatureName: 'Ayesha Khan',
    city: 'Lahore',
    qualification: 'BS',
    department: 'Operations',
  });
  const res = await postJson('/api/cv-submissions', form);
  assert.equal(res.status, 200);
  const { id } = await res.json();

  const list = await (await fetch(`${baseUrl}/api/admin/cv-submissions`, { headers: authHeader('admin', 'admin-pw-for-cv-test') })).json();
  const saved = list.submissions.find((s) => s.id === id);
  assert.ok(saved);
  assert.equal(saved.name, 'Ayesha Khan');
  assert.equal(saved.cnic, '12345-1234567-1');
  assert.equal(saved.dateOfBirth, '2000-05-10');
  assert.equal(saved.age, 25);
  assert.equal(saved.gender, 'Female');
  assert.equal(saved.employmentStatus, 'Student');
  assert.equal(saved.studentInstituteDegree, 'GC University - BSc Computer Science');
  assert.equal(saved.willingContract, true);
  assert.equal(saved.availableTimings, true);
  assert.equal(saved.chronicDisease, false);
  assert.equal(saved.referralName, 'Bilal Ahmed');
  assert.equal(saved.signatureName, 'Ayesha Khan');
  assert.equal(saved.source, 'walk-in-qr');
  // Qualification/Department/City are filled in by the candidate on the
  // form itself (see routes/publicForms.js), fetched straight into CV
  // Database - not typed in by HR after the fact.
  assert.equal(saved.city, 'Lahore');
  assert.equal(saved.qualification, 'BS');
  assert.equal(saved.department, 'Operations');
});

test('GET /admin/cv-submissions is available to ordinary HR by default (not admin-only) and scoped to its own office only', async () => {
  const fsdRes = await postJson('/api/cv-submissions', minimalSubmission({ name: 'Fsd Candidate', city: 'Faisalabad' }));
  const { id: fsdId } = await fsdRes.json();
  const lhrRes = await postJson('/api/cv-submissions', minimalSubmission({ name: 'Lhr Candidate', city: 'Lahore' }));
  const { id: lhrId } = await lhrRes.json();

  const fsdList = await (await fetch(`${baseUrl}/api/admin/cv-submissions`, { headers: authHeader('faisalabad_hr', 'fsd-pass-123') })).json();
  assert.equal(fsdList.submissions.status, undefined); // sanity: not an error body
  assert.ok(fsdList.submissions.some((s) => s.id === fsdId), 'Faisalabad HR sees its own office candidate');
  assert.ok(!fsdList.submissions.some((s) => s.id === lhrId), 'Faisalabad HR must NOT see Lahore candidates');

  const lhrList = await (await fetch(`${baseUrl}/api/admin/cv-submissions`, { headers: authHeader('lahore_hr', 'lhr-pass-123') })).json();
  assert.ok(lhrList.submissions.some((s) => s.id === lhrId), 'Lahore HR sees its own office candidate');
  assert.ok(!lhrList.submissions.some((s) => s.id === fsdId), 'Lahore HR must NOT see Faisalabad candidates');
});

test('GET /admin/cv-submissions: a restricted_admin without cvdatabase gets 403, one WITH it gets 200 scoped to its granted offices', async () => {
  const withoutIt = await fetch(`${baseUrl}/api/admin/cv-submissions`, { headers: authHeader('no_cv_admin', 'pw-no-cv') });
  assert.equal(withoutIt.status, 403);

  const lhrRes = await postJson('/api/cv-submissions', minimalSubmission({ name: 'Scoped Check Lahore', city: 'Lahore' }));
  const { id: lhrId } = await lhrRes.json();

  const withIt = await fetch(`${baseUrl}/api/admin/cv-submissions`, { headers: authHeader('cv_admin', 'pw-cv') });
  assert.equal(withIt.status, 200);
  const body = await withIt.json();
  assert.ok(!body.submissions.some((s) => s.id === lhrId), 'cv_admin is only granted Faisalabad, must not see Lahore');
});

test('DELETE /admin/cv-submissions/:id removes it, and 404s for an unknown id', async () => {
  const createRes = await postJson('/api/cv-submissions', minimalSubmission({ name: 'Delete Me' }));
  const { id } = await createRes.json();

  const delRes = await fetch(`${baseUrl}/api/admin/cv-submissions/${id}`, { method: 'DELETE', headers: authHeader('admin', 'admin-pw-for-cv-test') });
  assert.equal(delRes.status, 200);

  const list = await (await fetch(`${baseUrl}/api/admin/cv-submissions`, { headers: authHeader('admin', 'admin-pw-for-cv-test') })).json();
  assert.ok(!list.submissions.some((s) => s.id === id));

  const notFound = await fetch(`${baseUrl}/api/admin/cv-submissions/999999`, { method: 'DELETE', headers: authHeader('admin', 'admin-pw-for-cv-test') });
  assert.equal(notFound.status, 404);
});

test('DELETE /admin/cv-submissions/:id: HR can delete its own office candidate, but 404s (not 403) on another office\'s', async () => {
  const lhrRes = await postJson('/api/cv-submissions', minimalSubmission({ name: 'Cross Office Delete', city: 'Lahore' }));
  const { id: lhrId } = await lhrRes.json();

  const wrongOffice = await fetch(`${baseUrl}/api/admin/cv-submissions/${lhrId}`, { method: 'DELETE', headers: authHeader('faisalabad_hr', 'fsd-pass-123') });
  assert.equal(wrongOffice.status, 404, 'a Faisalabad HR account must not even learn a Lahore candidate exists');

  const rightOffice = await fetch(`${baseUrl}/api/admin/cv-submissions/${lhrId}`, { method: 'DELETE', headers: authHeader('lahore_hr', 'lhr-pass-123') });
  assert.equal(rightOffice.status, 200);
});

test('PATCH /admin/cv-submissions/:id updates a free-text field and a dropdown field, saved independently', async () => {
  const createRes = await postJson('/api/cv-submissions', minimalSubmission({ name: 'Patch Me' }));
  const { id } = await createRes.json();

  const res = await fetch(`${baseUrl}/api/admin/cv-submissions/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...authHeader('admin', 'admin-pw-for-cv-test') },
    body: JSON.stringify({ department: 'Operations', interviewer: 'Kinza Batool' }),
  });
  assert.equal(res.status, 200);
  const { submission } = await res.json();
  assert.equal(submission.department, 'Operations');
  assert.equal(submission.interviewer, 'Kinza Batool');
});

test('PATCH /admin/cv-submissions/:id rejects a dropdown value outside its fixed option list', async () => {
  const createRes = await postJson('/api/cv-submissions', minimalSubmission({ name: 'Bad Dropdown' }));
  const { id } = await createRes.json();

  const res = await fetch(`${baseUrl}/api/admin/cv-submissions/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...authHeader('admin', 'admin-pw-for-cv-test') },
    body: JSON.stringify({ status: 'Not A Real Status' }),
  });
  assert.equal(res.status, 400);
});

test('PATCH /admin/cv-submissions/:id: 404 for an unknown id, and HR can PATCH its own office\'s candidate but 404s on another office\'s', async () => {
  const notFound = await fetch(`${baseUrl}/api/admin/cv-submissions/999999`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...authHeader('admin', 'admin-pw-for-cv-test') },
    body: JSON.stringify({ department: 'Ops' }),
  });
  assert.equal(notFound.status, 404);

  const lhrRes = await postJson('/api/cv-submissions', minimalSubmission({ name: 'Cross Office Patch', city: 'Lahore' }));
  const { id: lhrId } = await lhrRes.json();

  const wrongOffice = await fetch(`${baseUrl}/api/admin/cv-submissions/${lhrId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...authHeader('faisalabad_hr', 'fsd-pass-123') },
    body: JSON.stringify({ department: 'Ops' }),
  });
  assert.equal(wrongOffice.status, 404, 'a Faisalabad HR account must not even learn a Lahore candidate exists');

  const rightOffice = await fetch(`${baseUrl}/api/admin/cv-submissions/${lhrId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...authHeader('lahore_hr', 'lhr-pass-123') },
    body: JSON.stringify({ department: 'Ops' }),
  });
  assert.equal(rightOffice.status, 200);
});

test('GET /admin/cv-submissions/export returns an xlsx file, available to ordinary HR too (not admin-only)', async () => {
  const res = await fetch(`${baseUrl}/api/admin/cv-submissions/export`, { headers: authHeader('admin', 'admin-pw-for-cv-test') });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /spreadsheetml/);

  const hrRes = await fetch(`${baseUrl}/api/admin/cv-submissions/export`, { headers: authHeader('faisalabad_hr', 'fsd-pass-123') });
  assert.equal(hrRes.status, 200, 'CV Database is now available to ordinary HR by default, same as Leads');
});

async function readNameColumn(res) {
  const buf = Buffer.from(await res.arrayBuffer());
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf);
  const sheet = wb.getWorksheet('CV Database');
  const names = [];
  sheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return; // header
    names.push(row.getCell(2).value); // column 2 = Name, see cvDatabaseExcelExport.js COLUMNS
  });
  return names;
}

test('GET /admin/cv-submissions/export?date=... only includes that calendar day\'s submissions', async () => {
  const inDayRes = await postJson('/api/cv-submissions', minimalSubmission({ name: 'Filter Today', city: 'Faisalabad' }));
  await inDayRes.json();
  const oldRes = await postJson('/api/cv-submissions', minimalSubmission({ name: 'Filter Old Day', city: 'Faisalabad' }));
  const { id: oldId } = await oldRes.json();
  const twoDaysAgo = Date.now() - 2 * 24 * 60 * 60 * 1000;
  db.prepare('UPDATE cv_submissions SET created_at = ? WHERE id = ?').run(twoDaysAgo, oldId);

  const todayIso = new Date().toISOString().slice(0, 10);
  const res = await fetch(`${baseUrl}/api/admin/cv-submissions/export?date=${todayIso}`, { headers: authHeader('admin', 'admin-pw-for-cv-test') });
  assert.equal(res.status, 200);
  const names = await readNameColumn(res);
  assert.ok(names.includes('Filter Today'));
  assert.ok(!names.includes('Filter Old Day'), 'a submission from 2 days ago must not appear in a single-day export');

  const badDate = await fetch(`${baseUrl}/api/admin/cv-submissions/export?date=not-a-date`, { headers: authHeader('admin', 'admin-pw-for-cv-test') });
  assert.equal(badDate.status, 400);
});

test('GET /admin/cv-submissions/export?status=Shortlisted only includes that Status', async () => {
  const shortlistedRes = await postJson('/api/cv-submissions', minimalSubmission({ name: 'Filter Shortlisted', city: 'Faisalabad' }));
  const { id: shortlistedId } = await shortlistedRes.json();
  const otherRes = await postJson('/api/cv-submissions', minimalSubmission({ name: 'Filter Not Shortlisted', city: 'Faisalabad' }));
  await otherRes.json();

  await fetch(`${baseUrl}/api/admin/cv-submissions/${shortlistedId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...authHeader('admin', 'admin-pw-for-cv-test') },
    body: JSON.stringify({ status: 'Shortlisted' }),
  });

  const res = await fetch(`${baseUrl}/api/admin/cv-submissions/export?status=Shortlisted`, { headers: authHeader('admin', 'admin-pw-for-cv-test') });
  assert.equal(res.status, 200);
  const names = await readNameColumn(res);
  assert.ok(names.includes('Filter Shortlisted'));
  assert.ok(!names.includes('Filter Not Shortlisted'));

  const badStatus = await fetch(`${baseUrl}/api/admin/cv-submissions/export?status=NotARealStatus`, { headers: authHeader('admin', 'admin-pw-for-cv-test') });
  assert.equal(badStatus.status, 400);
});

test('GET /admin/cv-submissions/public-base-url reflects PUBLIC_BASE_URL, available to ordinary HR too', async () => {
  const res = await fetch(`${baseUrl}/api/admin/cv-submissions/public-base-url`, { headers: authHeader('admin', 'admin-pw-for-cv-test') });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok('publicBaseUrl' in body);

  const hrRes = await fetch(`${baseUrl}/api/admin/cv-submissions/public-base-url`, { headers: authHeader('faisalabad_hr', 'fsd-pass-123') });
  assert.equal(hrRes.status, 200);
});

// --- Referrals - a filtered view of the same cv_submissions rows CV
// Database reads, restricted to ones with a referral actually filled in on
// the public form, with its OWN independently-grantable permission key ----

test('GET /admin/referrals is available to ordinary HR by default, only shows submissions WITH a referral, and is office-scoped', async () => {
  const withReferral = await postJson(
    '/api/cv-submissions',
    minimalSubmission({ name: 'Has Referral', city: 'Faisalabad', referralName: 'Bilal Ahmed', referralContact: '03027654321' })
  );
  const { id: withReferralId } = await withReferral.json();
  const noReferral = await postJson('/api/cv-submissions', minimalSubmission({ name: 'No Referral', city: 'Faisalabad' }));
  const { id: noReferralId } = await noReferral.json();
  const otherOfficeReferral = await postJson(
    '/api/cv-submissions',
    minimalSubmission({ name: 'Lahore Referral', city: 'Lahore', referralName: 'Sana Khan', referralContact: '03119998888' })
  );
  const { id: otherOfficeId } = await otherOfficeReferral.json();

  const res = await fetch(`${baseUrl}/api/admin/referrals`, { headers: authHeader('faisalabad_hr', 'fsd-pass-123') });
  assert.equal(res.status, 200, 'Referrals is now available to ordinary HR by default, same as CV Database');
  const body = await res.json();
  assert.ok(body.referrals.some((r) => r.id === withReferralId));
  assert.ok(!body.referrals.some((r) => r.id === noReferralId), 'a submission with no referral must not appear here');
  assert.ok(!body.referrals.some((r) => r.id === otherOfficeId), 'a Faisalabad HR account must not see a Lahore referral');

  const found = body.referrals.find((r) => r.id === withReferralId);
  assert.equal(found.referralName, 'Bilal Ahmed');
  assert.equal(found.referralContact, '03027654321');
  assert.equal(found.name, 'Has Referral');
});

test('GET /admin/referrals requires its OWN "referrals" permission - having "cvdatabase" alone is not enough', async () => {
  const cvOnly = await fetch(`${baseUrl}/api/admin/referrals`, { headers: authHeader('cv_admin', 'pw-cv') });
  assert.equal(cvOnly.status, 403, 'cvdatabase and referrals are independently grantable, not the same permission');

  const withReferrals = await fetch(`${baseUrl}/api/admin/referrals`, { headers: authHeader('referrals_admin', 'pw-referrals') });
  assert.equal(withReferrals.status, 200);
});
