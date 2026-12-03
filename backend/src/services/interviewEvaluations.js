// interviewEvaluations.js - DB-backed layer for the Interview Evaluation
// Form (see db/index.js's comment on interview_evaluations). One row per
// CV Database candidate (cv_submission_id, one-to-one), holding both
// interviewers' independent scoring - see interviewEvaluationFields.js for
// the full field list this validates against and maps to/from camelCase.
//
// Per explicit instruction, an interviewer picks THEMSELVES first (from the
// same fixed list CV Database's Interviewer dropdown already uses -
// cvSubmissions.INTERVIEWER_OPTIONS), then the candidate, then EXPLICITLY
// which slot ("1st"/"2nd" Interviewer) they're filling in - the frontend
// (InterviewEvaluationForm.jsx) works out which slots are available to them
// (empty, or already carrying their own name) and lets them pick, since the
// SAME interviewer is allowed to fill in both slots themselves (e.g.
// genuinely conducting a second interview) - it is NOT required that a
// different person does the 2nd interview. This service layer only
// validates the interviewer NAME is one of INTERVIEWER_OPTIONS wherever
// it's written (now any trimmed name, see saveEvaluation); it does not
// itself restrict which slot a given name may occupy.

const { db } = require('../db');
const { ALL_COLUMNS, RECOMMENDATION_OPTIONS, snakeToCamel, camelToSnake } = require('./interviewEvaluationFields');

function rowToEvaluation(row) {
  if (!row) return null;
  const result = { id: row.id, cvSubmissionId: row.cv_submission_id, updatedAt: row.updated_at };
  for (const col of ALL_COLUMNS) result[snakeToCamel(col)] = row[col];
  return result;
}

function getEvaluation(cvSubmissionId) {
  const row = db.prepare('SELECT * FROM interview_evaluations WHERE cv_submission_id = ?').get(cvSubmissionId);
  return rowToEvaluation(row);
}

// Which cv_submission ids already have ANY evaluation row at all (even just
// a 1st interviewer's data, not necessarily both interviewers/complete) -
// used by the candidate dropdown (routes/admin.js .../candidates) to badge
// each name "New" or "Done" and sort the not-yet-evaluated ones first, per
// explicit instruction.
function listEvaluatedCvSubmissionIds() {
  return new Set(db.prepare('SELECT cv_submission_id FROM interview_evaluations').all().map((r) => r.cv_submission_id));
}

// patch: a subset of ALL_COLUMNS' camelCase names -> new value. Unknown keys
// are ignored (same lenient-whole-shape-PATCH pattern as cvSubmissions.js).
// firstInterviewer/secondInterviewer may be any name (the form's "Custom..."
// option, and offices with no fixed list, e.g. Lahore/Faisalabad) - only
// trimmed, non-empty and at most MAX_INTERVIEWER_NAME_LENGTH chars;
// recommendation must be one of RECOMMENDATION_OPTIONS. Weightage/remarks
// are free text - the real paper form's own scoring notation is loose
// (a mix of numbers and short notes), not worth over-constraining here.
//
// Optional optimistic concurrency: if patch.expectedUpdatedAt is given and
// the stored row's updated_at differs (another interviewer saved since this
// form loaded), nothing is written and an error with .status = 409 is thrown.
const MAX_INTERVIEWER_NAME_LENGTH = 80;

function saveEvaluation(cvSubmissionId, patch) {
  const submission = db.prepare('SELECT id FROM cv_submissions WHERE id = ?').get(cvSubmissionId);
  if (!submission) throw new Error('Candidate not found.');

  const setClauses = [];
  const params = [];
  for (const [field, rawValue] of Object.entries(patch || {})) {
    const col = camelToSnake(field);
    if (!ALL_COLUMNS.includes(col)) continue;
    let value = rawValue === '' || rawValue == null ? null : String(rawValue);
    // Validated on the COLUMN, so a snake_case body key can't skip the check.
    if (col === 'first_interviewer' || col === 'second_interviewer') {
      if (value !== null) {
        value = value.trim();
        if (!value) throw new Error(`${snakeToCamel(col)} must not be blank.`);
        if (value.length > MAX_INTERVIEWER_NAME_LENGTH) {
          throw new Error(`${snakeToCamel(col)} must be at most ${MAX_INTERVIEWER_NAME_LENGTH} characters.`);
        }
      }
    }
    if (col === 'recommendation' && value !== null && !RECOMMENDATION_OPTIONS.includes(value)) {
      throw new Error(`recommendation must be one of: ${RECOMMENDATION_OPTIONS.join(', ')}.`);
    }
    if (setClauses.includes(`${col} = ?`)) continue; // camel + snake key for the same column
    setClauses.push(`${col} = ?`);
    params.push(value);
  }

  const existing = db.prepare('SELECT id, updated_at FROM interview_evaluations WHERE cv_submission_id = ?').get(cvSubmissionId);
  const expected = patch && patch.expectedUpdatedAt;
  if (expected !== undefined && expected !== null && expected !== '' && (existing ? existing.updated_at : null) !== Number(expected)) {
    const err = new Error('This evaluation was changed by someone else since you opened it. Reload and try again.');
    err.status = 409;
    throw err;
  }
  if (existing) {
    if (setClauses.length > 0) {
      db.prepare(`UPDATE interview_evaluations SET ${setClauses.join(', ')}, updated_at = ? WHERE cv_submission_id = ?`).run(
        ...params,
        Date.now(),
        cvSubmissionId
      );
    }
  } else {
    const columns = ['cv_submission_id', ...ALL_COLUMNS, 'updated_at'];
    const values = [cvSubmissionId, ...ALL_COLUMNS.map((col) => {
      const idx = setClauses.indexOf(`${col} = ?`);
      return idx === -1 ? null : params[idx];
    }), Date.now()];
    db.prepare(`INSERT INTO interview_evaluations (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...values);
  }
  return getEvaluation(cvSubmissionId);
}

module.exports = {
  getEvaluation,
  saveEvaluation,
  listEvaluatedCvSubmissionIds,
  RECOMMENDATION_OPTIONS,
  MAX_INTERVIEWER_NAME_LENGTH,
};
