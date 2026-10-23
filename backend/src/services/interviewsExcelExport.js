// interviewsExcelExport.js - Generates the "scheduled interviews for one
// day" Excel file HR can download from the Leads tab's calendar picker.
// Pure formatting layer, no DB calls - pass in leads already filtered to a
// single calendar day (see services/leads.js listInterviewsOnDate).

const ExcelJS = require('exceljs');
const { OUTCOME_LABELS } = require('./leads');

const COLUMNS = [
  { header: 'Interview Time', key: 'interviewTime', width: 16 },
  { header: 'Name', key: 'name', width: 26 },
  { header: 'Phone', key: 'phone', width: 16 },
  { header: 'Email', key: 'email', width: 26 },
  { header: 'Living City', key: 'livingCity', width: 14 },
  { header: 'Job Applied For', key: 'jobAppliedFor', width: 20 },
  { header: 'Source Office', key: 'sourceOffice', width: 16 },
  { header: 'Channel', key: 'channel', width: 12 },
  { header: 'Outcome', key: 'outcome', width: 14 },
];

function formatTime(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const hh = d.getHours() % 12 === 0 ? 12 : d.getHours() % 12;
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm} ${d.getHours() >= 12 ? 'PM' : 'AM'}`;
}

// leads: the array listInterviewsOnDate(...) (or, when dateLabel is null,
// listLeads(...) - every lead in scope, not just ones with an interview
// date) returns (raw DB rows - snake_case columns). officeLabel/dateLabel
// are only used for the sheet title; dateLabel null means "all leads".
async function buildInterviewsWorkbook(leads, { officeLabel, dateLabel }) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'AimsTech Recruitment Dashboard';
  workbook.created = new Date();

  const sheet = workbook.addWorksheet(dateLabel ? `Interviews ${dateLabel}` : 'All Leads');
  sheet.columns = COLUMNS;
  sheet.getRow(1).font = { bold: true };

  for (const lead of leads) {
    let outcomeLabel = '';
    if (lead.interview_outcome) {
      try {
        // Try to parse as JSON array (new format - multiple outcomes)
        const outcomes = JSON.parse(lead.interview_outcome);
        if (Array.isArray(outcomes)) {
          outcomeLabel = outcomes.map((o) => OUTCOME_LABELS[o] || o).join(', ');
        }
      } catch {
        // Fall back to single string (old format)
        outcomeLabel = OUTCOME_LABELS[lead.interview_outcome] || lead.interview_outcome;
      }
    }
    sheet.addRow({
      interviewTime: formatTime(lead.interview_date),
      name: lead.name || '',
      phone: lead.phone,
      email: lead.email || '',
      livingCity: lead.living_city,
      jobAppliedFor: lead.job_applied_for || '',
      sourceOffice: lead.source_office || '',
      channel: lead.channel || 'whatsapp',
      outcome: outcomeLabel,
    });
  }

  if (leads.length === 0) {
    const scopeMsg = dateLabel ? `no interviews scheduled for ${dateLabel}` : 'no leads';
    sheet.addRow({ name: `(${scopeMsg}${officeLabel ? ` - ${officeLabel}` : ''})` });
  }

  return workbook.xlsx.writeBuffer();
}

// Scheduled_Interviews_{OfficeName}_{YYYY-MM-DD}.xlsx, or
// All_Leads_{OfficeName}.xlsx when dateStr is null (no date filter) and no
// explicit `prefix` override is given. `prefix` (e.g. 'Unscheduled_Candidates'
// - see routes/admin.js /interviews/export filter=unscheduled|scheduled)
// lets a caller that isn't filtering by a specific calendar date still get
// a filename that says what the list actually is, instead of the generic
// "All_Leads" default.
function buildFileName(officeLabel, dateStr, prefix) {
  const safeLabel = String(officeLabel || 'All_Offices').replace(/[^a-zA-Z0-9_-]+/g, '_');
  if (dateStr) return `Scheduled_Interviews_${safeLabel}_${dateStr}.xlsx`;
  if (prefix) return `${prefix}_${safeLabel}.xlsx`;
  return `All_Leads_${safeLabel}.xlsx`;
}

module.exports = { buildInterviewsWorkbook, buildFileName };
