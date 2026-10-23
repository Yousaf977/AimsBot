// Preset quick-pick remarks for the Interview Outcomes tab's Remark
// dropdown (see OutcomeTracker.jsx) - picking one of these writes its own
// text straight onto the candidate's row (see routes/admin.js PATCH
// /leads/:id/remark), same as picking an outcome does. '__custom__' is a
// special sentinel (never sent to the backend) that opens a free-text box
// instead, for anything not covered by this list - add/edit/remove entries
// here freely, nothing else needs to change for a new preset to show up.
export const REMARK_OPTIONS = [
  { value: 'Will call back', label: 'Will call back' },
  { value: 'No answer, will retry', label: 'No answer, will retry' },
  { value: 'Asked to call later', label: 'Asked to call later' },
  { value: 'Requested reschedule', label: 'Requested reschedule' },
  { value: 'Confirmed attending', label: 'Confirmed attending' },
  { value: 'Documents pending', label: 'Documents pending' },
  { value: 'Follow up needed', label: 'Follow up needed' },
  { value: '__custom__', label: 'Custom…' },
];
