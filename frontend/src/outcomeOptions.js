// Mirrors backend/src/services/leads.js OUTCOME_LABELS exactly (same keys,
// same order) - the recruitment pipeline stage a candidate is currently at.
// Shared by LeadsViewer.jsx and InterviewScheduler.jsx so both "Interview
// Outcome" dropdowns always offer the exact same full pipeline, not two
// silently-drifting subsets of it.
export const OUTCOME_OPTIONS = [
  { value: '', label: 'Not decided' },
  { value: 'called_1st', label: '1st time Called' },
  { value: 'called_2nd', label: '2nd time Called' },
  { value: 'called_3rd', label: '3rd time Called' },
  { value: 'called_4th', label: '4th time Called' },
  { value: 'busy', label: 'Busy' },
  { value: 'not_responding', label: 'Not Responding' },
  { value: 'not_interested', label: 'Not Interested' },
  { value: 'located_afar', label: 'Located Afar' },
  { value: 'under_18', label: 'Under 18' },
  { value: 'hang_up', label: 'Hang Up' },
  { value: 'scheduled', label: 'Scheduled' },
  { value: 'rescheduled', label: 'Rescheduled' },
  { value: 'showed_up', label: 'Showed up' },
  { value: 'conducted', label: 'Conducted' },
  { value: 'shortlisted', label: 'Shortlisted' },
  { value: 'rejected', label: 'Rejected' },
  { value: 'training_acknowledged', label: 'Training Acknowledged' },
  { value: 'showed_up_first_day', label: 'Showed up on First Day' },
  { value: 'showed_up_graduation_day', label: 'Showed Up on Graduation Day' },
  { value: 'graduated', label: 'Graduated' },
  { value: 'failed', label: 'Failed' },
];

// interview_outcome is a JSON array string; legacy rows hold a bare code.
export function parseOutcomes(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.filter(Boolean);
    return parsed ? [String(parsed)] : [];
  } catch {
    return [raw];
  }
}

export function serializeOutcomes(list) {
  return list && list.length > 0 ? JSON.stringify(list) : null;
}

// Applies an {add, remove} change to a stored interview_outcome value.
export function applyOutcomeChange(raw, { add = [], remove = [] }) {
  const next = parseOutcomes(raw).filter((o) => !remove.includes(o));
  for (const o of add) if (!next.includes(o)) next.push(o);
  return serializeOutcomes(next);
}

export function invertOutcomeChange({ add = [], remove = [] }) {
  return { add: remove, remove: add };
}

// Sends one add/remove change; the server merges it atomically and returns
// the resulting array (or undefined if it didn't).
export async function patchOutcome(apiFetch, leadId, change) {
  const data = await apiFetch(`/admin/leads/${leadId}/interview-outcome`, { method: 'PATCH', body: JSON.stringify(change) });
  return Array.isArray(data?.outcomes) ? data.outcomes : undefined;
}
