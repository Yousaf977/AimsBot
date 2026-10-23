// tardyExcelExport.js - Generates the Excel report HR currently fills by
// hand, from already-computed monthly summaries (see tardyService.js
// getMonthlySummary - this file has no DB calls of its own, it's purely a
// formatting layer over whatever summaries it's handed).
//
// Format matches HR's real existing manual report ("Thumb Impression
// Report"): grouped by department, then by employee, one row PER PUNCH
// (every day worked, not just late ones), with a per-employee signature/
// total-points footer row - not the earlier one-row-per-employee-per-month
// summary style.

const ExcelJS = require('exceljs');
const { DAY_CLASSIFICATION_LABELS } = require('./tardyPolicy');

const COLUMNS = [
  { header: 'Emp ID', key: 'employeeId', width: 10 },
  { header: 'Name', key: 'name', width: 26 },
  { header: 'Time', key: 'time', width: 12 },
  { header: 'Date', key: 'date', width: 12 },
  { header: 'Tardy Points', key: 'points', width: 13 },
  { header: 'Remarks', key: 'remarks', width: 20 },
];

function remarksFor(day) {
  // HR's own classification (Informed/Uninformed Late or Absent, Approved/
  // Unapproved Leave - see tardyPolicy.js DAY_CLASSIFICATIONS) always wins
  // when set - it's the most specific, most deliberately-entered
  // information about this exact day, so it replaces the generic
  // "Absent"/"Waived"/"Approved" labels below rather than sitting
  // alongside them.
  if (day.classification && DAY_CLASSIFICATION_LABELS[day.classification]) {
    return DAY_CLASSIFICATION_LABELS[day.classification];
  }
  // A record exists for this day but carries no valid punch time (ZKBio has
  // no attendance shown, i.e. no thumb impression at all that day) - per
  // explicit instruction, this reads as "Absent" rather than the old,
  // unclear "TIME IN" placeholder.
  if (day.noPunch) return 'Absent';
  // Synthetic gap-filled row (see tardyService.js fillAbsentDaysForEntry) - no record exists
  // for this day at all, which on a working day (not Sunday, not a
  // declared holiday) means the same thing as an explicit no-punch record.
  if (day.synthesizedAbsent) return 'Absent';
  // Per explicit instruction: a day whose tardy was waived (day override,
  // e.g. a rain day) shows WHY right in the Remarks column, not just a
  // blank/zero that looks unexplained next to a real arrival time.
  if (day.waived) return `Waived${day.waivedReason ? ` - ${day.waivedReason}` : ''}`;
  // A single day HR individually corrected (see tardyService.js
  // dailyOverridden) - distinct from a day-wide waiver, so it gets its own
  // label rather than reusing "Waived".
  if (day.dailyOverridden) return `Approved${day.dailyOverrideReason ? ` - ${day.dailyOverrideReason}` : ''}`;
  return '';
}

// 'YYYY-MM' | ['YYYY-MM', ...] | { from, to } -> label text.
function rangeLabel(month, sep, sorted) {
  if (month && !Array.isArray(month) && typeof month === 'object') return `${month.from}${sep === ', ' ? ' to ' : '_to_'}${month.to}`;
  if (!Array.isArray(month)) return month;
  return (sorted ? month.slice().sort() : month).join(sep);
}

const NO_DEPARTMENT_LABEL = '(No Department)';
const MANAGEMENT_SECTION_LABEL = 'MANAGEMENT';

// One employee's block of day rows + signature/total footer - shared by
// both the Management section and the regular department sections below so
// they can never render differently from each other.
// Absent (no-thumb) working days are already part of emp.days - filled in by
// tardyService.getMonthlySummary so the dashboard and this report agree.
function renderEmployeeRows(sheet, emp) {
  const days = emp.days || [];
  for (const day of days) {
    const dayRow = sheet.addRow({
      employeeId: emp.employeeId,
      name: emp.employeeName || '',
      date: day.workDate,
      time: day.actualPunchTime || '',
      points: day.points || '',
      remarks: remarksFor(day),
    });
    // Per explicit instruction: a day whose tardy was actually deducted
    // (points > 0 - not a no-punch day, not waived) stands out in bold, so
    // a genuine penalty day is never lost among the on-time rows. A
    // synthesized Absent day stands out too, the same way, since it's just
    // as much something HR needs to notice as a late arrival is.
    if (day.points > 0 || day.synthesizedAbsent) dayRow.font = { bold: true };
  }
  if (days.length === 0) {
    sheet.addRow({ employeeId: emp.employeeId, name: emp.employeeName || '', remarks: 'No attendance data this month' });
  }

  const footerRow = sheet.addRow({ remarks: `Signature: ______________`, points: `Total: ${emp.totalPoints}` });
  footerRow.font = { italic: true };
}

// summaries: the array getMonthlySummary(...) returns. officeLabel/month are
// only used for the sheet title, not for filtering - pass in already-scoped
// summaries. `month` may be a single 'YYYY-MM' string or an array of them
// (HR selecting several months at once - see admin.js parseMonthsParam) -
// summaries already have each employee's days COMBINED across every
// selected month by getMonthlySummary (which also fills in Absent days), so this just needs a sensible label. `month` may also be { from, to }.
async function buildTardyReportWorkbook(summaries, { officeLabel, month }) {
  const monthLabel = rangeLabel(month, ', ');
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'AimsTech Tardy Points Automation';
  workbook.created = new Date();

  const sheet = workbook.addWorksheet(`Tardy Report ${monthLabel}`.slice(0, 31)); // Excel sheet names cap at 31 chars
  sheet.columns = COLUMNS;
  sheet.getRow(1).font = { bold: true };

  // Management Personnel first, per explicit instruction - a dedicated
  // section ahead of every department group, not just sorted first within
  // each one, so they're unmistakably "on top" of the whole report however
  // many departments follow. Excluded from their own department's group
  // below so nobody appears twice.
  const managementEmployees = summaries.filter((s) => s.isManagement).sort((a, b) => (a.employeeName || '').localeCompare(b.employeeName || ''));
  if (managementEmployees.length > 0) {
    const mgmtHeaderRow = sheet.addRow({ employeeId: MANAGEMENT_SECTION_LABEL });
    sheet.mergeCells(mgmtHeaderRow.number, 1, mgmtHeaderRow.number, COLUMNS.length);
    mgmtHeaderRow.font = { bold: true };
    mgmtHeaderRow.alignment = { horizontal: 'left' };
    for (const emp of managementEmployees) renderEmployeeRows(sheet, emp);
  }

  const byDepartment = new Map();
  for (const s of summaries) {
    if (s.isManagement) continue;
    const dept = s.department || NO_DEPARTMENT_LABEL;
    if (!byDepartment.has(dept)) byDepartment.set(dept, []);
    byDepartment.get(dept).push(s);
  }
  const departments = [...byDepartment.keys()].sort((a, b) => a.localeCompare(b));

  for (const dept of departments) {
    const deptHeaderRow = sheet.addRow({ employeeId: dept });
    sheet.mergeCells(deptHeaderRow.number, 1, deptHeaderRow.number, COLUMNS.length);
    deptHeaderRow.font = { bold: true };
    deptHeaderRow.alignment = { horizontal: 'left' };

    const employees = byDepartment.get(dept).sort((a, b) => (a.employeeName || '').localeCompare(b.employeeName || ''));
    for (const emp of employees) renderEmployeeRows(sheet, emp);
  }

  if (summaries.length === 0) {
    sheet.addRow({ employeeId: '(no employees with attendance data this month)' });
  }

  return workbook.xlsx.writeBuffer();
}

// Tardy_Report_{OfficeName}_{YYYY-MM}.xlsx (or {YYYY-MM}_to_{YYYY-MM} for
// several selected months) - officeLabel is sanitized in case it's ever a
// comma-joined multi-office label (e.g. an admin exporting more than one
// office at once) rather than a single clean city name.
function buildFileName(officeLabel, month) {
  const safeLabel = String(officeLabel).replace(/[^a-zA-Z0-9_-]+/g, '_');
  const monthLabel = rangeLabel(month, '_to_', true);
  return `Tardy_Report_${safeLabel}_${monthLabel}.xlsx`;
}

module.exports = { buildTardyReportWorkbook, buildFileName };
