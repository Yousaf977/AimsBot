const { db } = require('../db');
const { DEFAULT_COMPANY_KNOWLEDGE } = require('../knowledge/companyKnowledge');

function getKnowledge() {
  const row = db.prepare('SELECT value FROM company_info WHERE key = ?').get('knowledge');
  if (!row) return DEFAULT_COMPANY_KNOWLEDGE;

  let stored;
  try {
    stored = JSON.parse(row.value);
  } catch {
    return DEFAULT_COMPANY_KNOWLEDGE;
  }

  // Merge with current defaults so fields added to the knowledge base after
  // a deployment's first boot (e.g. interviewWindow/mapsLink/website) are
  // always present, even for DB rows seeded before those fields existed -
  // while still preserving any admin-edited values already stored.
  const offices = {};
  for (const city of Object.keys(DEFAULT_COMPANY_KNOWLEDGE.offices)) {
    offices[city] = { ...DEFAULT_COMPANY_KNOWLEDGE.offices[city], ...(stored.offices?.[city] || {}) };
  }

  return { ...DEFAULT_COMPANY_KNOWLEDGE, ...stored, offices };
}

// Admin Panel writes back a partial or full knowledge object (e.g. just a
// changed basicSalary or an updated office address); we shallow-merge onto
// the current stored value so unrelated fields are never clobbered.
function updateKnowledge(partial) {
  const current = getKnowledge();
  const merged = { ...current, ...partial };
  if (partial.offices) merged.offices = { ...current.offices, ...partial.offices };
  if (partial.employeeBenefits) {
    merged.employeeBenefits = { ...current.employeeBenefits, ...partial.employeeBenefits };
  }

  db.prepare(
    `INSERT INTO company_info (key, value) VALUES ('knowledge', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(JSON.stringify(merged));

  return merged;
}

module.exports = { getKnowledge, updateKnowledge };
