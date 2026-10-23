// Verifies the Excel export actually produces a valid, readable .xlsx file
// matching HR's real manual report format (grouped by department, then
// employee, one row per punch/day) - round-trips the generated buffer back
// through ExcelJS itself rather than just checking "it didn't throw."

const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');

const { buildTardyReportWorkbook, buildFileName } = require('../src/services/tardyExcelExport');

const SAMPLE_SUMMARIES = [
  {
    office: 'Faisalabad', employeeId: 'E001', employeeName: 'Ali Khan', department: 'Operations',
    lateInstances: 2, totalPoints: 3, deductionDays: 0, deductionLabel: 'None',
    incentiveEligible: true, flaggedForReview: false, notes: '', noPunchDays: 1,
    lateDays: [{ workDate: '2026-08-03', scheduledStartTime: '3:00 PM', actualPunchTime: '3:20 PM', minutesLate: 20, points: 2 }],
    days: [
      { workDate: '2026-08-03', noPunch: false, minutesLate: 20, points: 2, scheduledStartTime: '3:00 PM', actualPunchTime: '3:20 PM' },
      { workDate: '2026-08-04', noPunch: false, minutesLate: -5, points: 0, scheduledStartTime: '3:00 PM', actualPunchTime: '2:55 PM' },
      { workDate: '2026-08-05', noPunch: true, minutesLate: null, points: 0, scheduledStartTime: '3:00 PM', actualPunchTime: null },
    ],
  },
  {
    office: 'Faisalabad', employeeId: 'E002', employeeName: 'Sana Malik', department: 'HR',
    lateInstances: 0, totalPoints: 0, deductionDays: 0, deductionLabel: 'None',
    incentiveEligible: true, flaggedForReview: true, notes: 'Checked with HR', noPunchDays: 0,
    lateDays: [],
    days: [{ workDate: '2026-08-03', noPunch: false, minutesLate: -10, points: 0, scheduledStartTime: '2:45 PM', actualPunchTime: '2:35 PM' }],
  },
];

test('buildTardyReportWorkbook produces a real .xlsx buffer with department/employee grouping and one row per punch', async () => {
  const buffer = await buildTardyReportWorkbook(SAMPLE_SUMMARIES, { officeLabel: 'Faisalabad', month: '2026-08' });
  assert.ok(Buffer.isBuffer(buffer) || buffer instanceof Uint8Array);
  assert.ok(buffer.length > 0);

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  const sheet = workbook.worksheets[0];

  const headerRow = sheet.getRow(1).values.filter(Boolean);
  assert.deepEqual(headerRow, ['Emp ID', 'Name', 'Time', 'Date', 'Tardy Points', 'Remarks']);

  // Departments sort alphabetically: HR before Operations. The header row's
  // cells are merged across all columns, so every entry in `.values` echoes
  // the same text - just check the first cell.
  assert.equal(sheet.getRow(2).values[1], 'HR');

  const sanaRow = sheet.getRow(3).values;
  assert.equal(sanaRow[1], 'E002');
  assert.equal(sanaRow[2], 'Sana Malik');
  assert.equal(sanaRow[3], '2:35 PM');
  assert.equal(sanaRow[4], '2026-08-03');
  assert.equal(sanaRow[5], '');
  assert.equal(sanaRow[6], '');

  const sanaFooterRow = sheet.getRow(4).values;
  assert.match(sanaFooterRow[6], /Signature/);
  assert.match(sanaFooterRow[5], /Total: 0/);

  assert.equal(sheet.getRow(5).values[1], 'Operations');

  const aliLateRow = sheet.getRow(6).values;
  assert.equal(aliLateRow[1], 'E001');
  assert.equal(aliLateRow[2], 'Ali Khan');
  assert.equal(aliLateRow[3], '3:20 PM');
  assert.equal(aliLateRow[4], '2026-08-03');
  assert.equal(aliLateRow[5], 2);
  assert.equal(aliLateRow[6], '');

  const aliNoPunchRow = sheet.getRow(8).values;
  assert.equal(aliNoPunchRow[3], '');
  assert.equal(aliNoPunchRow[4], '2026-08-05');
  assert.equal(aliNoPunchRow[6], 'Absent'); // no thumb record = Absent (per requested behaviour), not the old 'TIME IN' placeholder

  const aliFooterRow = sheet.getRow(9).values;
  assert.match(aliFooterRow[5], /Total: 3/);
});

test('buildTardyReportWorkbook bolds a genuinely-deducted day and shows the waiver reason in Remarks for a waived one', async () => {
  const summaries = [
    {
      office: 'Faisalabad', employeeId: 'E003', employeeName: 'Bilal Rain', department: 'Operations',
      lateInstances: 1, totalPoints: 2, deductionDays: 0, deductionLabel: 'None',
      incentiveEligible: true, flaggedForReview: false, notes: '', noPunchDays: 0,
      lateDays: [{ workDate: '2026-08-06', scheduledStartTime: '3:00 PM', actualPunchTime: '3:25 PM', minutesLate: 25, points: 2 }],
      days: [
        // Genuinely deducted - should be bold, no Remarks reason.
        { workDate: '2026-08-06', noPunch: false, minutesLate: 25, points: 2, scheduledStartTime: '3:00 PM', actualPunchTime: '3:25 PM', waived: false, waivedReason: '' },
        // Waived by a day override - not bold (0 points), Remarks shows why.
        { workDate: '2026-08-07', noPunch: false, minutesLate: 12, points: 0, scheduledStartTime: '3:00 PM', actualPunchTime: '3:12 PM', waived: true, waivedReason: 'Heavy rain' },
      ],
    },
  ];
  const buffer = await buildTardyReportWorkbook(summaries, { officeLabel: 'Faisalabad', month: '2026-08' });
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  const sheet = workbook.worksheets[0];

  const deductedRow = sheet.getRow(3); // row 1 header, row 2 department, row 3 first day
  assert.equal(deductedRow.values[5], 2);
  assert.equal(deductedRow.font?.bold, true, 'a day that actually cost points must stand out in bold');
  assert.equal(deductedRow.values[6], '', 'no waiver reason on a day that was not waived');

  const waivedRow = sheet.getRow(4);
  assert.equal(waivedRow.values[5], '', '0 points renders blank, same convention as any other on-time day');
  assert.notEqual(waivedRow.font?.bold, true, 'a waived (0-point) day must not be bold');
  assert.equal(waivedRow.values[6], 'Waived - Heavy rain');
});

test('buildTardyReportWorkbook handles an empty summaries array without throwing', async () => {
  const buffer = await buildTardyReportWorkbook([], { officeLabel: 'Lahore', month: '2026-08' });
  assert.ok(buffer.length > 0);
});

test('buildTardyReportWorkbook groups employees with no department under "(No Department)"', async () => {
  const buffer = await buildTardyReportWorkbook(
    [{ office: 'Lahore', employeeId: 'E010', employeeName: 'No Dept Guy', department: '', totalPoints: 0, days: [] }],
    { officeLabel: 'Lahore', month: '2026-08' }
  );
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  const sheet = workbook.worksheets[0];
  assert.equal(sheet.getRow(2).values[1], '(No Department)');
});

test('buildFileName matches the required pattern', () => {
  assert.equal(buildFileName('Faisalabad', '2026-08'), 'Tardy_Report_Faisalabad_2026-08.xlsx');
});

test('buildFileName sanitizes an unusual office label (e.g. a multi-office admin export)', () => {
  assert.equal(buildFileName('Faisalabad, Lahore', '2026-08'), 'Tardy_Report_Faisalabad_Lahore_2026-08.xlsx');
});
