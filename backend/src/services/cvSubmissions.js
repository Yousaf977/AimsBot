// cvSubmissions.js - DB-backed layer for the "CV Database" (see
// db/index.js's comment on cv_submissions). No office scoping, no bot logic
// - just create/list/update/delete over one flat table, matching the
// "separate, simple list" this was built as per explicit instruction.
//
// Two groups of fields:
//  - Candidate-filled fields (name..source, plus qualification/department/
//    city below): come from the public walk-in form (AT/REC-II "General
//    Information Form") - see routes/publicForms.js - set once at
//    createSubmission time. Per explicit instruction, qualification/
//    department/city are candidate-filled on the form itself (not HR-typed
//    after the fact) but HR can still correct them afterwards same as the
//    rest of EDITABLE_FIELDS below.
//  - HR-tracked fields (batch..leftResignTerminate below): the rest of HR's
//    existing spreadsheet columns, filled in manually from the CV Database
//    tab after the candidate has been in for interview. Free-text ones
//    accept anything; the rest are dropdowns validated against the exact
//    option lists HR specified, mirrored in frontend/src/components/
//    CvDatabase.jsx so the <select> options and server-side validation never
//    silently drift apart.

const { db } = require('../db');

const CANDIDATE_SOURCE_OPTIONS = ['Reference', 'Walk-in', 'Indeed', 'LinkedIn', 'Meta Ads'];
const REMARKS_OPTIONS = ['Scheduled', 'Unscheduled'];
const INTERVIEWER_OPTIONS = ['Abdul Samad', 'Kinza Batool', 'Emma Umer'];
const STATUS_OPTIONS = ['Shortlisted', 'Rejected', 'Further Interview', 'Pending'];
const ACKNOWLEDGEMENT_OPTIONS = ['ACKNOWLEGED', 'Not-ACKNOWLEGED', 'N/A'];
const APPEARED_OPTIONS = ['Appeared', 'N/A']; // shared by appearedFirstDay + graduationDay
const FINAL_STATUS_OPTIONS = ['Failed', 'Hired', 'N/A', 'Hang Up'];
const LEFT_RESIGN_TERMINATE_OPTIONS = [
  'POOR COMMUNICATION', 'NO ANSWER', 'INVALID NUM', 'STUDENT/NOT INTERESTED',
  'NOT RESPONDING', 'COME TOMORROW', 'POWERED OFF', 'BUSY', 'CALL BACK',
];

// column (camelCase) -> null (free text, any string) or the fixed option list
// it must be one of. Order here is the canonical field list `updateSubmission`
// accepts - anything not in this map is silently ignored, not an error, so a
// PATCH body can freely include read-only fields without failing.
const EDITABLE_FIELDS = {
  qualification: null,
  department: null,
  city: null,
  batch: null,
  candidateSource: CANDIDATE_SOURCE_OPTIONS,
  remarks: REMARKS_OPTIONS,
  scheduledDate: null,
  appearedDate: null,
  interviewer: INTERVIEWER_OPTIONS,
  status: STATUS_OPTIONS,
  acknowledgement: ACKNOWLEDGEMENT_OPTIONS,
  appearedFirstDay: APPEARED_OPTIONS,
  graduationDay: APPEARED_OPTIONS,
  finalStatus: FINAL_STATUS_OPTIONS,
  leftResignTerminate: LEFT_RESIGN_TERMINATE_OPTIONS,
};

const CAMEL_TO_COLUMN = {
  qualification: 'qualification',
  department: 'department',
  city: 'city',
  batch: 'batch',
  candidateSource: 'candidate_source',
  remarks: 'remarks',
  scheduledDate: 'scheduled_date',
  appearedDate: 'appeared_date',
  interviewer: 'interviewer',
  status: 'status',
  acknowledgement: 'acknowledgement',
  appearedFirstDay: 'appeared_first_day',
  graduationDay: 'graduation_day',
  finalStatus: 'final_status',
  leftResignTerminate: 'left_resign_terminate',
};

function createSubmission({
  name,
  cnic,
  dateOfBirth,
  age,
  gender,
  phone,
  email,
  employmentStatus,
  studentInstituteDegree,
  positionApplied,
  positionAppliedOther,
  willingContract,
  availableTimings,
  chronicDisease,
  chronicDiseaseDetails,
  referralName,
  referralContact,
  signatureName,
  cvLink,
  source,
  qualification,
  department,
  city,
}) {
  const info = db
    .prepare(
      `INSERT INTO cv_submissions (
         name, cnic, date_of_birth, age, gender, phone, email,
         employment_status, student_institute_degree, position_applied, position_applied_other,
         willing_contract, available_timings, chronic_disease, chronic_disease_details,
         referral_name, referral_contact, signature_name, cv_link, source, created_at,
         qualification, department, city
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      name || null,
      cnic || null,
      dateOfBirth || null,
      age ?? null,
      gender || null,
      phone || null,
      email || null,
      employmentStatus || null,
      studentInstituteDegree || null,
      positionApplied || null,
      positionAppliedOther || null,
      willingContract == null ? null : willingContract ? 1 : 0,
      availableTimings == null ? null : availableTimings ? 1 : 0,
      chronicDisease == null ? null : chronicDisease ? 1 : 0,
      chronicDiseaseDetails || null,
      referralName || null,
      referralContact || null,
      signatureName || null,
      cvLink || null,
      source || null,
      Date.now(),
      qualification || null,
      department || null,
      city || null
    );
  return info.lastInsertRowid;
}

function rowToSubmission(r) {
  return {
    id: r.id,
    name: r.name,
    cnic: r.cnic,
    dateOfBirth: r.date_of_birth,
    age: r.age,
    gender: r.gender,
    phone: r.phone,
    email: r.email,
    employmentStatus: r.employment_status,
    studentInstituteDegree: r.student_institute_degree,
    positionApplied: r.position_applied,
    positionAppliedOther: r.position_applied_other,
    willingContract: r.willing_contract == null ? null : !!r.willing_contract,
    availableTimings: r.available_timings == null ? null : !!r.available_timings,
    chronicDisease: r.chronic_disease == null ? null : !!r.chronic_disease,
    chronicDiseaseDetails: r.chronic_disease_details,
    referralName: r.referral_name,
    referralContact: r.referral_contact,
    signatureName: r.signature_name,
    cvLink: r.cv_link,
    source: r.source,
    createdAt: r.created_at,
    qualification: r.qualification,
    department: r.department,
    city: r.city,
    batch: r.batch,
    candidateSource: r.candidate_source,
    remarks: r.remarks,
    scheduledDate: r.scheduled_date,
    appearedDate: r.appeared_date,
    interviewer: r.interviewer,
    status: r.status,
    acknowledgement: r.acknowledgement,
    appearedFirstDay: r.appeared_first_day,
    graduationDay: r.graduation_day,
    finalStatus: r.final_status,
    leftResignTerminate: r.left_resign_terminate,
  };
}

// city: the `scope` shape resolveOfficeScopeFor (routes/admin.js) already
// hands every other office-scoped resource (Leads/Interviews/Tardy) -
// a single city string, an array of them (restricted_admin with no ?city=
// filter), or null/undefined for "no filter, every office" (root admin).
// Mirrors leads.js's buildCityClause exactly, just against `city` instead
// of `living_city`.
function buildCityClause(city) {
  if (Array.isArray(city)) {
    if (!city.length) return { empty: true };
    return { clause: `city IN (${city.map(() => '?').join(',')})`, params: city };
  }
  if (city) return { clause: 'city = ?', params: [city] };
  return { clause: null, params: [] };
}

// createdAfter: same per-account history cutoff every other office-scoped
// resource respects (see routes/adminAuth.js req.adminHistoryCutoff) - an
// HR/restricted_admin account with one set must not see candidate data from
// before it here either, same as Leads/Interviews/Conversations.
//
// dateMs: same "one calendar day" filter Leads' Excel export already offers
// (see routes/admin.js /interviews/export + leads.js listInterviewsOnDate) -
// only submissions created on that day, local calendar time. Used by CV
// Database's "Show only this day" + scoped download, not the plain list.
// status: filters on the HR-set Status dropdown (see STATUS_OPTIONS below) -
// e.g. "only Shortlisted" for CV Database's scoped download, per explicit
// instruction. Combines with dateMs (both apply together when both given).
function listSubmissions({ city, createdAfter, dateMs, status } = {}) {
  const { clause: cityClause, params: cityParams, empty } = buildCityClause(city);
  if (empty) return [];
  const clauses = [cityClause, createdAfter ? 'created_at >= ?' : null];
  const params = [...cityParams];
  if (createdAfter) params.push(createdAfter);
  if (dateMs != null) {
    const dayStart = new Date(dateMs);
    dayStart.setHours(0, 0, 0, 0);
    const dayEnd = dayStart.getTime() + 24 * 60 * 60 * 1000;
    clauses.push('created_at >= ?', 'created_at < ?');
    params.push(dayStart.getTime(), dayEnd);
  }
  if (status) {
    clauses.push('status = ?');
    params.push(status);
  }
  const where = clauses.filter(Boolean).length ? `WHERE ${clauses.filter(Boolean).join(' AND ')}` : '';
  return db.prepare(`SELECT * FROM cv_submissions ${where} ORDER BY created_at DESC`).all(...params).map(rowToSubmission);
}

// Referrals tab (see routes/admin.js /referrals) - candidates who filled in
// the optional "Do you have any potential candidate to refer us" section on
// the public check-in form (routes/publicForms.js). Same underlying table
// and office-scoping as CV Database (mirrors how Interviews is a filtered
// view of the same `leads` table Leads itself reads), just restricted to
// rows that actually have a referral on them.
function listReferrals({ city, createdAfter } = {}) {
  return listSubmissions({ city, createdAfter }).filter(
    (s) => (s.referralName && s.referralName.trim()) || (s.referralContact && s.referralContact.trim())
  );
}

function deleteSubmission(id) {
  const info = db.prepare('DELETE FROM cv_submissions WHERE id = ?').run(id);
  if (info.changes === 0) throw new Error('Submission not found.');
}

// patch: a subset of EDITABLE_FIELDS' keys -> new value (string, or '' / null
// to clear). Unknown keys are ignored rather than rejected, so the frontend
// can PATCH `{ ...wholeRowShape }` without having to strip read-only fields
// first. Throws on a dropdown field given a value outside its fixed option
// list, or on an unknown id - both caught in routes/admin.js.
function updateSubmission(id, patch) {
  const existing = db.prepare('SELECT id FROM cv_submissions WHERE id = ?').get(id);
  if (!existing) throw new Error('Submission not found.');

  const setClauses = [];
  const params = [];
  for (const [field, rawValue] of Object.entries(patch || {})) {
    if (!(field in EDITABLE_FIELDS)) continue;
    let value = rawValue === '' || rawValue == null ? null : String(rawValue).trim() || null;
    // Office scoping matches city names exactly, so a typo like "lahore " or
    // a blank city used to hide the candidate from every office's view.
    if (field === 'city') {
      const offices = db.prepare('SELECT city FROM offices').all().map((r) => r.city);
      const match = value && offices.find((c) => c.toLowerCase() === value.toLowerCase());
      if (!match) throw new Error(`city must be one of: ${offices.join(', ')}.`);
      value = match;
    }
    const options = EDITABLE_FIELDS[field];
    if (value !== null && options && !options.includes(value)) {
      throw new Error(`${field} must be one of: ${options.join(', ')}.`);
    }
    setClauses.push(`${CAMEL_TO_COLUMN[field]} = ?`);
    params.push(value);
  }
  if (setClauses.length === 0) return rowToSubmission(db.prepare('SELECT * FROM cv_submissions WHERE id = ?').get(id));

  db.prepare(`UPDATE cv_submissions SET ${setClauses.join(', ')} WHERE id = ?`).run(...params, id);
  return rowToSubmission(db.prepare('SELECT * FROM cv_submissions WHERE id = ?').get(id));
}

module.exports = {
  createSubmission,
  listSubmissions,
  listReferrals,
  deleteSubmission,
  updateSubmission,
  CANDIDATE_SOURCE_OPTIONS,
  REMARKS_OPTIONS,
  INTERVIEWER_OPTIONS,
  STATUS_OPTIONS,
  ACKNOWLEDGEMENT_OPTIONS,
  APPEARED_OPTIONS,
  FINAL_STATUS_OPTIONS,
  LEFT_RESIGN_TERMINATE_OPTIONS,
};
