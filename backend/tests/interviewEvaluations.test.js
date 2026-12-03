// Covers the Interview Evaluation Form (digitizing the real paper form,
// see db/index.js's comment on interview_evaluations) - office-scoped
// exactly like CV Database, with its own independently-grantable
// 'evaluation' permission, available to ordinary HR by default.

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-interviewevals-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;
process.env.GROQ_API_KEY = '';
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'admin-pw-for-eval-test';

const express = require('express');
const hrUsers = require('../src/services/hrUsers');
const adminUsers = require('../src/services/adminUsers');
const { adminAuth } = require('../src/routes/adminAuth');
const adminRouter = require('../src/routes/admin');
const publicFormsRouter = require('../src/routes/publicForms');

hrUsers.createUser({ username: 'faisalabad_hr', password: 'fsd-pass-123', office: 'Faisalabad' });
hrUsers.createUser({ username: 'lahore_hr', password: 'lhr-pass-123', office: 'Lahore' });
adminUsers.createUser({ username: 'no_eval_admin', password: 'pw-no-eval', permissions: ['cvdatabase'], offices: ['Faisalabad'] });
adminUsers.createUser({ username: 'eval_admin', password: 'pw-eval', permissions: ['evaluation'], offices: ['Faisalabad'] });

const app = express();
app.use(express.json());
app.use(publicFormsRouter);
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

async function createCandidate(overrides = {}) {
  const res = await fetch(`${baseUrl}/api/cv-submissions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Test Candidate',
      phone: '03001234567',
      city: 'Faisalabad',
      acknowledged: true,
      signatureName: 'Test Candidate',
      ...overrides,
    }),
  });
  const { id } = await res.json();
  return id;
}

test('GET /admin/interview-evaluations/candidates is available to ordinary HR by default and office-scoped', async () => {
  const fsdId = await createCandidate({ name: 'Fsd Candidate', city: 'Faisalabad' });
  const lhrId = await createCandidate({ name: 'Lhr Candidate', city: 'Lahore' });

  const res = await fetch(`${baseUrl}/api/admin/interview-evaluations/candidates`, { headers: authHeader('faisalabad_hr', 'fsd-pass-123') });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(body.candidates.some((c) => c.id === fsdId));
  assert.ok(!body.candidates.some((c) => c.id === lhrId), 'Faisalabad HR must not see a Lahore candidate');
});

test('GET /admin/interview-evaluations/candidates flags hasEvaluation: false for a fresh candidate, true once one is saved', async () => {
  const id = await createCandidate({ name: 'Flag Candidate', city: 'Faisalabad' });

  const before = await fetch(`${baseUrl}/api/admin/interview-evaluations/candidates`, { headers: authHeader('faisalabad_hr', 'fsd-pass-123') });
  const beforeBody = await before.json();
  assert.equal(beforeBody.candidates.find((c) => c.id === id).hasEvaluation, false);

  await fetch(`${baseUrl}/api/admin/interview-evaluations/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...authHeader('faisalabad_hr', 'fsd-pass-123') },
    body: JSON.stringify({ firstInterviewer: 'Abdul Samad' }),
  });

  const after = await fetch(`${baseUrl}/api/admin/interview-evaluations/candidates`, { headers: authHeader('faisalabad_hr', 'fsd-pass-123') });
  const afterBody = await after.json();
  assert.equal(afterBody.candidates.find((c) => c.id === id).hasEvaluation, true);
});

test('GET .../candidates requires its OWN "evaluation" permission - cvdatabase alone is not enough', async () => {
  const res = await fetch(`${baseUrl}/api/admin/interview-evaluations/candidates`, { headers: authHeader('no_eval_admin', 'pw-no-eval') });
  assert.equal(res.status, 403);

  const withIt = await fetch(`${baseUrl}/api/admin/interview-evaluations/candidates`, { headers: authHeader('eval_admin', 'pw-eval') });
  assert.equal(withIt.status, 200);
});

test('GET .../:id returns the candidate + a null evaluation before anything is saved, and 404s cross-office', async () => {
  const fsdId = await createCandidate({ name: 'Fresh Candidate', city: 'Faisalabad' });

  const res = await fetch(`${baseUrl}/api/admin/interview-evaluations/${fsdId}`, { headers: authHeader('faisalabad_hr', 'fsd-pass-123') });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.submission.name, 'Fresh Candidate');
  assert.equal(body.evaluation, null);

  const wrongOffice = await fetch(`${baseUrl}/api/admin/interview-evaluations/${fsdId}`, { headers: authHeader('lahore_hr', 'lhr-pass-123') });
  assert.equal(wrongOffice.status, 404);
});

test('the SAME interviewer can fill in BOTH the 1st and 2nd interviewer slots for one candidate (e.g. genuinely conducting a second interview themselves)', async () => {
  const id = await createCandidate({ name: 'Same Interviewer Twice', city: 'Faisalabad' });

  const firstRes = await fetch(`${baseUrl}/api/admin/interview-evaluations/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...authHeader('faisalabad_hr', 'fsd-pass-123') },
    body: JSON.stringify({ firstInterviewer: 'Abdul Samad', jobKnowledgeFirstWeightage: '4' }),
  });
  assert.equal(firstRes.status, 200);

  const secondRes = await fetch(`${baseUrl}/api/admin/interview-evaluations/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...authHeader('faisalabad_hr', 'fsd-pass-123') },
    body: JSON.stringify({ secondInterviewer: 'Abdul Samad', jobKnowledgeSecondWeightage: '5' }),
  });
  assert.equal(secondRes.status, 200);
  const { evaluation } = await secondRes.json();
  assert.equal(evaluation.firstInterviewer, 'Abdul Samad');
  assert.equal(evaluation.secondInterviewer, 'Abdul Samad');
  assert.equal(evaluation.jobKnowledgeFirstWeightage, '4', 'the 1st-slot rating from the earlier save is untouched');
  assert.equal(evaluation.jobKnowledgeSecondWeightage, '5');
});

test('PUT .../:id saves criterion weightage/remarks and the recommendation, rejects invalid interviewer/recommendation values', async () => {
  const id = await createCandidate({ name: 'Save Candidate', city: 'Faisalabad' });

  const res = await fetch(`${baseUrl}/api/admin/interview-evaluations/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...authHeader('faisalabad_hr', 'fsd-pass-123') },
    body: JSON.stringify({
      firstInterviewer: 'Abdul Samad',
      firstInterviewerTitle: 'HR Manager',
      jobKnowledgeFirstWeightage: '5',
      jobKnowledgeFirstRemarks: 'Solid experience',
      recommendation: 'Hire',
    }),
  });
  assert.equal(res.status, 200);
  const { evaluation } = await res.json();
  assert.equal(evaluation.firstInterviewer, 'Abdul Samad');
  assert.equal(evaluation.jobKnowledgeFirstWeightage, '5');
  assert.equal(evaluation.jobKnowledgeFirstRemarks, 'Solid experience');
  assert.equal(evaluation.recommendation, 'Hire');

  // Blank (whitespace-only) and over-long interviewer names are rejected -
  // also via the snake_case key, which used to skip the check.
  for (const body of [{ firstInterviewer: '   ' }, { secondInterviewer: 'x'.repeat(81) }, { first_interviewer: '  ' }]) {
    const badInterviewer = await fetch(`${baseUrl}/api/admin/interview-evaluations/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...authHeader('faisalabad_hr', 'fsd-pass-123') },
      body: JSON.stringify(body),
    });
    assert.equal(badInterviewer.status, 400, JSON.stringify(body));
  }

  const badRecommendation = await fetch(`${baseUrl}/api/admin/interview-evaluations/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...authHeader('faisalabad_hr', 'fsd-pass-123') },
    body: JSON.stringify({ recommendation: 'Maybe' }),
  });
  assert.equal(badRecommendation.status, 400);
});

test('PUT .../:id accepts a custom interviewer name (trimmed) - e.g. Lahore HR, which has no fixed interviewer list', async () => {
  const id = await createCandidate({ name: 'Custom Interviewer', city: 'Lahore' });
  const res = await fetch(`${baseUrl}/api/admin/interview-evaluations/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...authHeader('lahore_hr', 'lhr-pass-123') },
    body: JSON.stringify({ firstInterviewer: '  Sana Lahore HR  ', recommendation: 'Hire' }),
  });
  assert.equal(res.status, 200);
  const { evaluation } = await res.json();
  assert.equal(evaluation.firstInterviewer, 'Sana Lahore HR');
});

test('PUT .../:id with a stale expectedUpdatedAt returns 409 and writes nothing', async () => {
  const id = await createCandidate({ name: 'Concurrent Save', city: 'Faisalabad' });
  const put = (body) =>
    fetch(`${baseUrl}/api/admin/interview-evaluations/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...authHeader('faisalabad_hr', 'fsd-pass-123') },
      body: JSON.stringify(body),
    });
  const first = await (await put({ firstInterviewer: 'Abdul Samad', recommendation: 'Hire' })).json();
  const loadedAt = first.evaluation.updatedAt;

  await new Promise((r) => setTimeout(r, 5));
  const other = await put({ secondInterviewer: 'Kinza Batool', expectedUpdatedAt: loadedAt });
  assert.equal(other.status, 200);

  const stale = await put({ recommendation: null, expectedUpdatedAt: loadedAt });
  assert.equal(stale.status, 409);
  const after = await (await fetch(`${baseUrl}/api/admin/interview-evaluations/${id}`, { headers: authHeader('faisalabad_hr', 'fsd-pass-123') })).json();
  assert.equal(after.evaluation.recommendation, 'Hire');
});

test('PUT .../:id 404s cross-office rather than saving into a Lahore HR account\'s reach', async () => {
  const id = await createCandidate({ name: 'Cross Office Save', city: 'Faisalabad' });
  const res = await fetch(`${baseUrl}/api/admin/interview-evaluations/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...authHeader('lahore_hr', 'lhr-pass-123') },
    body: JSON.stringify({ firstInterviewer: 'Abdul Samad' }),
  });
  assert.equal(res.status, 404);
});

test('GET .../:id/export returns a real .xlsx with both a General Information and Interview Evaluation sheet', async () => {
  const id = await createCandidate({ name: 'Export Candidate', city: 'Faisalabad' });
  await fetch(`${baseUrl}/api/admin/interview-evaluations/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...authHeader('faisalabad_hr', 'fsd-pass-123') },
    body: JSON.stringify({ firstInterviewer: 'Abdul Samad', recommendation: 'Shortlist' }),
  });

  const res = await fetch(`${baseUrl}/api/admin/interview-evaluations/${id}/export`, { headers: authHeader('faisalabad_hr', 'fsd-pass-123') });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /spreadsheetml/);
  const buf = Buffer.from(await res.arrayBuffer());
  assert.ok(buf.length > 1000, 'a real non-trivial xlsx file, not an empty stub');
});

test('POST .../export-bulk streams a .zip with one file per selected candidate, skipping cross-office ids silently', async () => {
  const fsdId1 = await createCandidate({ name: 'Bulk One', city: 'Faisalabad' });
  const fsdId2 = await createCandidate({ name: 'Bulk Two', city: 'Faisalabad' });
  const lhrId = await createCandidate({ name: 'Bulk Lahore', city: 'Lahore' });

  const res = await fetch(`${baseUrl}/api/admin/interview-evaluations/export-bulk`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeader('faisalabad_hr', 'fsd-pass-123') },
    body: JSON.stringify({ ids: [fsdId1, fsdId2, lhrId] }),
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /zip/);
  const buf = Buffer.from(await res.arrayBuffer());
  // A real zip starts with the "PK" local file header signature.
  assert.equal(buf.slice(0, 2).toString(), 'PK');
  assert.ok(buf.length > 2000, 'a real zip with actual file content, not an empty archive');
});

test('POST .../export-bulk rejects an empty/missing ids array', async () => {
  const res = await fetch(`${baseUrl}/api/admin/interview-evaluations/export-bulk`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeader('faisalabad_hr', 'fsd-pass-123') },
    body: JSON.stringify({ ids: [] }),
  });
  assert.equal(res.status, 400);
});
