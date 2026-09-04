const Database = require('better-sqlite3');

const DB_PATH = 'C:\\Users\\Operations\\Downloads\\TimeNet 1.db';
const INGEST_URL = 'http://127.0.0.1:3000/api/tardy-sync/ingest';
const SYNC_KEY = 'c96bd8f9ab6072e0d096b0f22b50b5ab72d9d087150defd4'; // Islamabad's real key
const OFFICE = 'Islamabad';
const MONTH_PREFIX = '2026-08';

// Confirmed with the user: whole departments IT/Social Media/QA are on the
// 2:45 PM shift, plus these specific named individuals in Operations/HR.
// Everyone else active gets the 3:00 PM agent shift. "Left" (ex-employees)
// is excluded entirely.
const MANAGEMENT_DEPARTMENTS = new Set(['IT', 'Social Media', 'QA']);
const MANAGEMENT_EMP_PINS = new Set(['32', '225', '242', '419', '447']); // Khizar, Fidaali, Abu Bakar, Kinza Batool, Emma Umer

const MANAGEMENT_START_MINUTES = 14 * 60 + 45; // 2:45 PM
const AGENT_START_MINUTES = 15 * 60; // 3:00 PM

function timeToMinutes(hhmmss) {
  const [h, m] = hhmmss.split(':').map(Number);
  return h * 60 + m;
}

async function main() {
  const db = new Database(DB_PATH, { readonly: true, fileMustExist: true });

  const employees = db.prepare(`
    SELECT e.id, e.emp_pin, e.emp_firstname, e.emp_lastname, d.dept_name
    FROM hr_employee e LEFT JOIN hr_department d ON d.id = e.department_id
    WHERE e.emp_active = 1 AND (d.dept_name IS NULL OR d.dept_name != 'Left')
  `).all();
  console.log(`Active employees (excluding "Left"): ${employees.length}`);

  const empById = new Map(employees.map((e) => [e.id, e]));

  // Earliest punch per employee per day this month - the "arrival" punch
  // (see tardyCalculator.js's documented convention).
  const dailyPunches = db.prepare(`
    SELECT employee_id, substr(punch_time, 1, 10) AS work_date, MIN(punch_time) AS first_punch
    FROM att_punches
    WHERE punch_time LIKE ?
    GROUP BY employee_id, work_date
  `).all(`${MONTH_PREFIX}%`);
  console.log(`Employee/day punch records this month: ${dailyPunches.length}`);

  db.close();

  const records = [];
  let skippedInactive = 0;
  for (const row of dailyPunches) {
    const emp = empById.get(row.employee_id);
    if (!emp) {
      skippedInactive += 1; // punch belongs to an inactive/"Left" employee - not synced
      continue;
    }
    const isManagement = MANAGEMENT_DEPARTMENTS.has(emp.dept_name) || MANAGEMENT_EMP_PINS.has(emp.emp_pin);
    const scheduledStartMinutes = isManagement ? MANAGEMENT_START_MINUTES : AGENT_START_MINUTES;
    const punchTimePart = row.first_punch.slice(11, 19); // "HH:MM:SS"
    const actualPunchMinutes = timeToMinutes(punchTimePart);

    records.push({
      employeeId: emp.emp_pin,
      employeeName: `${emp.emp_firstname || ''} ${emp.emp_lastname || ''}`.trim(),
      workDate: row.work_date,
      scheduledStartMinutes,
      actualPunchMinutes,
    });
  }

  console.log(`Records to push: ${records.length} (skipped ${skippedInactive} punches from inactive/unknown employees)`);

  const res = await fetch(INGEST_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Office-Sync-Key': SYNC_KEY },
    body: JSON.stringify({ office: OFFICE, records, errors: [] }),
  });
  const body = await res.json();
  console.log('Ingest response:', res.status, body);
}

main().catch((err) => {
  console.error('FAILED:', err);
  process.exit(1);
});
