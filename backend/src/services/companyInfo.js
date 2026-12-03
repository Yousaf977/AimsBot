const { db } = require('../db');
const { DEFAULT_COMPANY_KNOWLEDGE } = require('../knowledge/companyKnowledge');

class CompanyInfoConflictError extends Error {
  constructor(current) {
    super(
      `${current._updatedBy || 'Another user'} saved Company Info while you were editing it. Your changes were NOT saved - reload to see the latest values, then re-apply your edits.`
    );
    this.status = 409;
    this.current = current;
  }
}

function readStored() {
  const row = db.prepare('SELECT value FROM company_info WHERE key = ?').get('knowledge');
  if (!row) return null;
  try {
    return JSON.parse(row.value);
  } catch {
    return null;
  }
}

function getKnowledge() {
  const stored = readStored();
  if (!stored) return { ...DEFAULT_COMPANY_KNOWLEDGE, _version: 0 };

  // Merge with current defaults so fields added to the knowledge base after
  // a deployment's first boot (e.g. interviewWindow/mapsLink/website) are
  // always present, even for DB rows seeded before those fields existed -
  // while still preserving any admin-edited values already stored.
  const offices = {};
  for (const city of Object.keys(DEFAULT_COMPANY_KNOWLEDGE.offices)) {
    offices[city] = { ...DEFAULT_COMPANY_KNOWLEDGE.offices[city], ...(stored.offices?.[city] || {}) };
  }

  return { ...DEFAULT_COMPANY_KNOWLEDGE, ...stored, offices, _version: stored._version || 0 };
}

function trimStrings(obj) {
  if (typeof obj === 'string') return obj.trim();
  if (Array.isArray(obj)) return obj.map(trimStrings);
  if (obj && typeof obj === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(obj)) out[k] = trimStrings(v);
    return out;
  }
  return obj;
}

// Admin Panel writes back a partial or full knowledge object (e.g. just a
// changed basicSalary or an updated office address); merged onto the current
// stored value so unrelated fields are never clobbered.
//
// Concurrency: the Company Info editor route passes `expectedVersion` (the
// `_version` the editor loaded). If another HR user saved in between, the
// save is refused (409) instead of silently overwriting their changes.
// Internal callers that don't pass it keep last-write-wins. The whole
// read-check-write is synchronous (node:sqlite), so no other request can
// interleave with it.
function updateKnowledge(partialInput, { updatedBy, expectedVersion } = {}) {
  // eslint-disable-next-line no-unused-vars
  const { _version, _updatedBy, _updatedAt, _roleRenames, ...partial } = trimStrings(partialInput || {});
  const current = getKnowledge();

  if (expectedVersion != null && Number(expectedVersion) !== Number(current._version || 0)) {
    throw new CompanyInfoConflictError(current);
  }

  const merged = { ...current, ...partial };
  if (partial.offices) {
    merged.offices = { ...current.offices };
    for (const [city, o] of Object.entries(partial.offices)) {
      merged.offices[city] = { ...(current.offices[city] || {}), ...(o || {}) };
    }
  }
  if (partial.employeeBenefits) {
    merged.employeeBenefits = { ...current.employeeBenefits, ...partial.employeeBenefits };
  }
  if (Array.isArray(merged.openRoles)) {
    merged.openRoles = merged.openRoles.filter((r) => r && typeof r.title === 'string' && r.title.trim());
  }

  merged._version = (current._version || 0) + 1;
  merged._updatedBy = updatedBy || null;
  merged._updatedAt = Date.now();

  db.prepare(
    `INSERT INTO company_info (key, value) VALUES ('knowledge', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(JSON.stringify(merged));

  return { knowledge: getKnowledge(), roleRenames: _roleRenames && typeof _roleRenames === 'object' ? _roleRenames : {} };
}

module.exports = {
  getKnowledge,
  updateKnowledge: (partial, opts) => updateKnowledge(partial, opts).knowledge,
  updateKnowledgeDetailed: updateKnowledge,
  CompanyInfoConflictError,
};
