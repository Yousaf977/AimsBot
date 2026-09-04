// Office-specific interviewer lists - different offices have different teams
export const INTERVIEWER_OPTIONS_BY_OFFICE = {
  Faisalabad: [],
  Lahore: [],
  Islamabad: ['Abdul Samad', 'Kinza Batool', 'Emma Umer'],
};

// Get interviewers for a specific office
export function getInterviewersForOffice(office) {
  return INTERVIEWER_OPTIONS_BY_OFFICE[office] || [];
}

// Legacy: all interviewers across all offices (fallback)
export const INTERVIEWER_OPTIONS = Object.values(INTERVIEWER_OPTIONS_BY_OFFICE).flat();
