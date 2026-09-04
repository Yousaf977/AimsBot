const Database = require('better-sqlite3');
const db = new Database('C:\\Users\\Operations\\Downloads\\TimeNet.db', { readonly: true, fileMustExist: true });
for (const t of ['hr_employee', 'att_punches', 'att_day_details', 'hr_department', 'att_employee_shift', 'att_department_shift']) {
  const n = db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
  console.log(`${t}: ${n} rows`);
}
db.close();
