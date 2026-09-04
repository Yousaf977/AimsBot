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
