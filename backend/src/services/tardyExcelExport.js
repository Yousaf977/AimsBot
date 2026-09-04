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

const COLUMNS = [
  { header: 'Emp ID', key: 'employeeId', width: 10 },
  { header: 'Name', key: 'name', width: 26 },
  { header: 'Time', key: 'time', width: 12 },
  { header: 'Date', key: 'date', width: 12 },
  { header: 'Tardy Points', key: 'points', width: 13 },
  { header: 'Remarks', key: 'remarks', width: 20 },
];

function remarksFor(day) {
  // Only "no punch" is something this system actually tracks - the real PDF
  // also shows HALF DAY / LEAVE / ABSENT, but those come from HR's separate
  // manual leave records this module has no access to, so they're left for
  // HR to fill in by hand rather than guessed at here.
  if (day.noPunch) return 'TIME IN';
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

const NO_DEPARTMENT_LABEL = '(No Department)';

// summaries: the array getMonthlySummary(...) returns. officeLabel/month are
// only used for the sheet title, not for filtering - pass in already-scoped
// summaries. `month` may be a single 'YYYY-MM' string or an array of them
// (HR selecting several months at once - see admin.js parseMonthsParam) -
// summaries already have each employee's days COMBINED across every
// selected month by getMonthlySummary, so this just needs a sensible label.
async function buildTardyReportWorkbook(summaries, { officeLabel, month }) {
  const monthLabel = Array.isArray(month) ? month.join(', ') : month;
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'AimsTech Tardy Points Automation';
  workbook.created = new Date();

  const sheet = workbook.addWorksheet(`Tardy Report ${monthLabel}`.slice(0, 31)); // Excel sheet names cap at 31 chars
  sheet.columns = COLUMNS;
  sheet.getRow(1).font = { bold: true };

  const byDepartment = new Map();
  for (const s of summaries) {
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
    for (const emp of employees) {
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
        // (points > 0 - not a no-punch day, not waived) stands out in bold,
        // so a genuine penalty day is never lost among the on-time rows.
        if (day.points > 0) dayRow.font = { bold: true };
      }
      if (days.length === 0) {
        sheet.addRow({ employeeId: emp.employeeId, name: emp.employeeName || '', remarks: 'No attendance data this month' });
      }

      const footerRow = sheet.addRow({ remarks: `Signature: ______________`, points: `Total: ${emp.totalPoints}` });
      footerRow.font = { italic: true };
    }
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
  const monthLabel = Array.isArray(month) ? month.slice().sort().join('_to_') : month;
  return `Tardy_Report_${safeLabel}_${monthLabel}.xlsx`;
}

module.exports = { buildTardyReportWorkbook, buildFileName };
