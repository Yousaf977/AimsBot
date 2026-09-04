// interviewEvaluationExcelExport.js - Generates a single .xlsx per candidate
// with TWO sheets laid out to visually mirror the two real paper forms
// (AT/REC-II "General Information Form" and AT/REC "Interview Evaluation
// Form") - label/value grids with borders and section headers, not a flat
// spreadsheet row, since these are meant to be printed and filed per
// candidate exactly like the paper originals (per explicit instruction).
//
// buildBulkZip below wraps buildCandidateWorkbook per candidate into one
// .zip (via archiver) for the "select several and download one-by-one"
// case - each candidate still gets their own fully separate, printable file
// inside it, matching a real segregated paper file per person.

const ExcelJS = require('exceljs');
const archiver = require('archiver');
const { CRITERIA } = require('./interviewEvaluationFields');

const LABEL_WIDTH = 28;
const VALUE_WIDTH = 40;
const HEADER_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8A83C' } };
const SECTION_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF4E9D6' } };
const THIN_BORDER = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };

function yesNo(v) {
  if (v === true) return 'Yes';
  if (v === false) return 'No';
  return '';
}

function titleRow(sheet, text, span) {
  const row = sheet.addRow([text]);
  sheet.mergeCells(row.number, 1, row.number, span);
  row.font = { bold: true, size: 14 };
  row.alignment = { horizontal: 'center' };
  row.height = 22;
  return row;
}

function sectionRow(sheet, text, span) {
  const row = sheet.addRow([text]);
  sheet.mergeCells(row.number, 1, row.number, span);
  row.font = { bold: true, size: 11 };
  row.fill = SECTION_FILL;
  row.eachCell((cell) => { cell.border = THIN_BORDER; });
  return row;
}

function labelValueRow(sheet, label, value) {
  const row = sheet.addRow([label, value ?? '']);
  row.getCell(1).font = { bold: true };
  row.eachCell((cell) => { cell.border = THIN_BORDER; });
  return row;
}

function buildGeneralInfoSheet(workbook, submission) {
  const sheet = workbook.addWorksheet('General Information');
  sheet.columns = [{ width: LABEL_WIDTH }, { width: VALUE_WIDTH }];

  titleRow(sheet, 'AIMS TECHNOLOGIES - GENERAL INFORMATION FORM', 2);
  sheet.addRow([]);

  sectionRow(sheet, 'PERSONAL DETAILS', 2);
  labelValueRow(sheet, 'Full Name', submission.name);
  labelValueRow(sheet, 'CNIC No', submission.cnic);
  labelValueRow(sheet, 'Date of Birth', submission.dateOfBirth);
  labelValueRow(sheet, 'Age', submission.age);
  labelValueRow(sheet, 'Gender', submission.gender);
  labelValueRow(sheet, 'Personal Contact No', submission.phone);
  labelValueRow(sheet, 'Email', submission.email);
  labelValueRow(sheet, 'City', submission.city);

  sheet.addRow([]);
  sectionRow(sheet, 'JOB DETAILS', 2);
  labelValueRow(sheet, 'Current Employment Status', submission.employmentStatus);
  if (submission.employmentStatus === 'Student') {
    labelValueRow(sheet, 'Institute and Degree', submission.studentInstituteDegree);
  }
  labelValueRow(
    sheet,
    'Position Applied',
    submission.positionApplied === 'Other' ? submission.positionAppliedOther : submission.positionApplied
  );
  labelValueRow(sheet, 'Qualification', submission.qualification);
  labelValueRow(sheet, 'Department', submission.department);
  labelValueRow(sheet, 'Willing to sign 1-year contract?', yesNo(submission.willingContract));
  labelValueRow(sheet, 'Available 3pm-12am?', yesNo(submission.availableTimings));
  labelValueRow(
    sheet,
    'Chronic disease?',
    submission.chronicDisease ? `Yes - ${submission.chronicDiseaseDetails || ''}` : yesNo(submission.chronicDisease)
  );

  sheet.addRow([]);
  sectionRow(sheet, 'REFERRAL', 2);
  labelValueRow(sheet, 'Referral Name', submission.referralName);
  labelValueRow(sheet, 'Referral Contact No', submission.referralContact);

  sheet.addRow([]);
  sectionRow(sheet, 'ACKNOWLEDGEMENT', 2);
  labelValueRow(sheet, 'Candidate Signature', submission.signatureName);
  labelValueRow(sheet, 'Submitted', submission.createdAt ? new Date(submission.createdAt).toLocaleString() : '');

  return sheet;
}

function buildEvaluationSheet(workbook, submission, evaluation) {
  const e = evaluation || {};
  const sheet = workbook.addWorksheet('Interview Evaluation');
  const columns = [
    { width: 30 },
    { width: 14 },
    { width: 30 },
    { width: 14 },
    { width: 30 },
  ];
  sheet.columns = columns;

  titleRow(sheet, 'AIMS TECHNOLOGIES - INTERVIEW EVALUATION FORM', 5);
  sheet.addRow([]);

  labelValueRow(sheet, 'Name of Candidate', submission.name);
  sheet.mergeCells(sheet.lastRow.number, 2, sheet.lastRow.number, 5);
  const posRow = sheet.addRow(['Position Applied For', submission.positionApplied === 'Other' ? submission.positionAppliedOther : submission.positionApplied]);
  posRow.getCell(1).font = { bold: true };
  sheet.mergeCells(posRow.number, 2, posRow.number, 5);
  posRow.eachCell((cell) => { cell.border = THIN_BORDER; });

  const interviewer1Row = sheet.addRow(['1st Interviewer', e.firstInterviewer, 'Title', e.firstInterviewerTitle]);
  interviewer1Row.getCell(1).font = { bold: true };
  interviewer1Row.getCell(3).font = { bold: true };
  interviewer1Row.eachCell((cell) => { cell.border = THIN_BORDER; });
  const interviewer2Row = sheet.addRow(['2nd Interviewer', e.secondInterviewer, 'Title', e.secondInterviewerTitle]);
  interviewer2Row.getCell(1).font = { bold: true };
  interviewer2Row.getCell(3).font = { bold: true };
  interviewer2Row.eachCell((cell) => { cell.border = THIN_BORDER; });

  sheet.addRow([]);
  const headerRow = sheet.addRow(['Description', '1st Weightage', '1st Remarks', '2nd Weightage', '2nd Remarks']);
  headerRow.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = HEADER_FILL;
    cell.border = THIN_BORDER;
  });

  for (const criterion of CRITERIA) {
    const camel = (suffix) => criterion.key.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase()) + suffix;
    const row = sheet.addRow([
      criterion.label,
      e[camel('FirstWeightage')] || '',
      e[camel('FirstRemarks')] || '',
      e[camel('SecondWeightage')] || '',
      e[camel('SecondRemarks')] || '',
    ]);
    row.getCell(1).font = { bold: true };
    row.eachCell((cell) => { cell.border = THIN_BORDER; cell.alignment = { wrapText: true, vertical: 'top' }; });
  }

  sheet.addRow([]);
  const recRow = sheet.addRow(['Recommendation for HR Department', e.recommendation || '']);
  recRow.getCell(1).font = { bold: true };
  sheet.mergeCells(recRow.number, 2, recRow.number, 5);
  recRow.eachCell((cell) => { cell.border = THIN_BORDER; });

  sheet.addRow([]);
  const sig1 = sheet.addRow(["1st Interviewer's Signature", e.firstInterviewerSignature, 'Date', e.firstInterviewerDate]);
  sig1.getCell(1).font = { bold: true };
  sig1.getCell(3).font = { bold: true };
  sig1.eachCell((cell) => { cell.border = THIN_BORDER; });
  const sig2 = sheet.addRow(["2nd Interviewer's Signature", e.secondInterviewerSignature, 'Date', e.secondInterviewerDate]);
  sig2.getCell(1).font = { bold: true };
  sig2.getCell(3).font = { bold: true };
  sig2.eachCell((cell) => { cell.border = THIN_BORDER; });

  return sheet;
}

async function buildCandidateWorkbook(submission, evaluation) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'AimsTech Interview Evaluation';
  workbook.created = new Date();
  buildGeneralInfoSheet(workbook, submission);
  buildEvaluationSheet(workbook, submission, evaluation);
  return workbook.xlsx.writeBuffer();
}

function safeFileNamePart(name) {
  return (name || 'candidate').replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '') || 'candidate';
}

function buildFileName(submission) {
  return `Interview_Evaluation_${safeFileNamePart(submission.name)}_${submission.id}.xlsx`;
}

// entries: [{ submission, evaluation }] - streams a .zip with one .xlsx per
// entry (named the same way buildFileName does) to the given writable
// stream (res, when called from the export-bulk route).
function streamBulkZip(entries, outputStream) {
  const archive = archiver('zip', { zlib: { level: 9 } });
  archive.pipe(outputStream);
  const finished = (async () => {
    for (const { submission, evaluation } of entries) {
      const buffer = await buildCandidateWorkbook(submission, evaluation);
      archive.append(Buffer.from(buffer), { name: buildFileName(submission) });
    }
    await archive.finalize();
  })();
  return finished;
}

module.exports = { buildCandidateWorkbook, buildFileName, streamBulkZip };
