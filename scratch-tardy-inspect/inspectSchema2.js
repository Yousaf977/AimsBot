const Database = require('better-sqlite3');
const db = new Database('C:\\Users\\Operations\\Downloads\\TimeNet 1.db', { readonly: true, fileMustExist: true });

const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all();
console.log(`Found ${tables.length} table(s)\n`);

const interesting = ['hr_employee', 'hr_department', 'hr_position', 'att_punches', 'att_day_details', 'att_shift', 'att_timetable', 'att_employee_shift', 'att_department_shift'];

for (const t of interesting) {
  try {
    const n = db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
    console.log(`${t}: ${n} rows`);
  } catch (err) {
    console.log(`${t}: ERROR - ${err.message}`);
  }
}

console.log('\n--- Non-zero tables overall ---');
for (const { name } of tables) {
  try {
    const n = db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get().n;
    if (n > 0) console.log(`${name}: ${n} rows`);
  } catch {
    /* skip unreadable tables */
  }
}

db.close();
