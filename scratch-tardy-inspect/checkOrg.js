const Database = require('better-sqlite3');
const db = new Database('C:\\Users\\Operations\\Downloads\\TimeNet.db', { readonly: true, fileMustExist: true });

for (const table of ['hr_employee', 'hr_department', 'hr_position', 'att_shift', 'att_timetable', 'att_employee_shift', 'att_department_shift']) {
  console.log(`--- ${table} ---`);
  console.log(JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all(), null, 2));
}
db.close();
