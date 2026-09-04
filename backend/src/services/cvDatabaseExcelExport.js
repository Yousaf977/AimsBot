// cvDatabaseExcelExport.js - Generates an Excel export of the CV Database
// tab, matching the exact column layout of HR's existing manual tracking
// sheet (see services/cvSubmissions.js for the field list/dropdown options
// this mirrors) - one row per candidate submission, in the same order the
// dashboard table shows them.

const ExcelJS = require('exceljs');

const COLUMNS = [
  { header: 'Date', key: 'date', width: 12 },
  { header: 'Name', key: 'name', width: 24 },
  { header: 'CNIC', key: 'cnic', width: 18 },
  { header: 'Phone Number', key: 'phone', width: 16 },
  { header: 'Gender', key: 'gender', width: 10 },
  { header: 'Qualifications', key: 'qualification', width: 16 },
  { header: 'Department', key: 'department', width: 14 },
  { header: 'City', key: 'city', width: 12 },
  { header: 'Source', key: 'candidateSource', width: 12 },
  { header: 'Remarks', key: 'remarks', width: 13 },
  { header: 'Scheduled Date', key: 'scheduledDate', width: 14 },
  { header: 'Appeared Date', key: 'appearedDate', width: 14 },
  { header: 'Interviewer', key: 'interviewer', width: 15 },
  { header: 'Status', key: 'status', width: 13 },
  { header: 'Batch', key: 'batch', width: 10 },
  { header: 'Acknowledgement', key: 'acknowledgement', width: 16 },
  { header: 'Appeared on 1st day', key: 'appearedFirstDay', width: 16 },
  { header: 'Graduation Day', key: 'graduationDay', width: 14 },
  { header: 'Final Status', key: 'finalStatus', width: 12 },
  { header: 'Left/Resign/Terminate', key: 'leftResignTerminate', width: 22 },
];

function formatDate(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`;
}

async function buildCvDatabaseWorkbook(submissions) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'AimsTech CV Database';
  workbook.created = new Date();

  const sheet = workbook.addWorksheet('CV Database');
  sheet.columns = COLUMNS;
  sheet.getRow(1).font = { bold: true };

  for (const s of submissions) {
    sheet.addRow({
      date: formatDate(s.createdAt),
      name: s.name,
      cnic: s.cnic,
      phone: s.phone,
      gender: s.gender,
      qualification: s.qualification,
      department: s.department,
      city: s.city,
      candidateSource: s.candidateSource,
      remarks: s.remarks,
      scheduledDate: s.scheduledDate,
      appearedDate: s.appearedDate,
      interviewer: s.interviewer,
      status: s.status,
      batch: s.batch,
      acknowledgement: s.acknowledgement,
      appearedFirstDay: s.appearedFirstDay,
      graduationDay: s.graduationDay,
      finalStatus: s.finalStatus,
      leftResignTerminate: s.leftResignTerminate,
    });
  }

  return workbook.xlsx.writeBuffer();
}

// dateLabel: the specific 'YYYY-MM-DD' day this export was scoped to (see
// routes/admin.js /cv-submissions/export's "Show only this day" support) -
// falls back to today's date when downloading everything, matching how
// tardyExcelExport/interviewsExcelExport name their own "all data" exports.
// statusLabel: e.g. "Shortlisted" when scoped to just that Status value.
function buildFileName(dateLabel, statusLabel) {
  const datePart = dateLabel || new Date().toISOString().slice(0, 10);
  const statusPart = statusLabel ? `_${statusLabel.replace(/\s+/g, '_')}` : '';
  return `CV_Database_${datePart}${statusPart}.xlsx`;
}

module.exports = { buildCvDatabaseWorkbook, buildFileName };
