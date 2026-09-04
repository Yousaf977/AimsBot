// interviewEvaluationFields.js - the field/column list for the Interview
// Evaluation Form (see db/index.js's interview_evaluations table and
// services/interviewEvaluations.js), single-sourced here so the DB schema,
// the service's validation/mapping, and (indirectly, via the API response
// shape) the frontend never drift apart. Mirrors the real paper
// "INTERVIEW EVALUATION FORM" (AT/REC, updated 10 May 2024) field-by-field -
// same 10 rated criteria, each independently scored by a 1st AND 2nd
// interviewer with a Weightage + Remarks pair, exactly like the paper grid.
//
// Naming: "first"/"second" spelled out (not "1st"/"2nd") in both the DB
// columns and the camelCase API field names purely so the two are
// mechanically convertible via a plain snake_case<->camelCase transform -
// a name starting with a digit can't be a valid camelCase segment.

const CRITERIA = [
  { key: 'job_knowledge', label: 'Job Knowledge / Experience' },
  { key: 'communication', label: 'Communication / Interpersonal Skills' },
  { key: 'judgement', label: 'Judgement/Initiative/Flexibility' },
  { key: 'motivation', label: 'Motivation / Enthusiasm' },
  { key: 'job_skills', label: 'Job Skills' },
  { key: 'general_appearance', label: 'General Appearance' },
  { key: 'overall_rating', label: 'Overall Rating/Weightage' },
  { key: 'medical_issue', label: 'Any Medical Issue?' },
  { key: 'employee_referrals', label: 'Employee referrals' },
  { key: 'offered_salary', label: 'Offered Salary' },
];

// Every criterion contributes 4 columns: weightage/remarks x first/second
// interviewer - matches the paper form's two side-by-side rating columns.
function criterionColumns(key) {
  return [`${key}_first_weightage`, `${key}_first_remarks`, `${key}_second_weightage`, `${key}_second_remarks`];
}

const CRITERION_COLUMNS = CRITERIA.flatMap((c) => criterionColumns(c.key));

// The rest of the paper form: interviewer identity/title/signature/date for
// each of the two interviewers, plus the final Hire/Do Not Hire/Shortlist/
// Further Interview recommendation.
const BASE_COLUMNS = [
  'first_interviewer',
  'first_interviewer_title',
  'first_interviewer_signature',
  'first_interviewer_date',
  'second_interviewer',
  'second_interviewer_title',
  'second_interviewer_signature',
  'second_interviewer_date',
  'recommendation',
];

const ALL_COLUMNS = [...BASE_COLUMNS, ...CRITERION_COLUMNS];

const RECOMMENDATION_OPTIONS = ['Hire', 'Do Not Hire', 'Shortlist', 'Further Interview'];

function snakeToCamel(s) {
  return s.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());
}

function camelToSnake(s) {
  return s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
}

module.exports = {
  CRITERIA,
  CRITERION_COLUMNS,
  BASE_COLUMNS,
  ALL_COLUMNS,
  RECOMMENDATION_OPTIONS,
  snakeToCamel,
  camelToSnake,
};
