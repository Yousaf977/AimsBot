const Database = require('better-sqlite3');
const db = new Database('C:\\Users\\Operations\\Downloads\\TimeNet 1.db', { readonly: true, fileMustExist: true });

console.log('--- att_workstate (code -> alias) ---');
console.log(db.prepare('SELECT ws_code, ws_alias FROM att_workstate').all());

console.log('\n--- one employee, one full day of punches (employee_id=1, 2024-12-03) ---');
console.log(db.prepare(`
  SELECT punch_time, workstate FROM att_punches
  WHERE employee_id = 1 AND punch_time LIKE '2024-12-03%'
  ORDER BY punch_time
`).all());

console.log('\n--- distinct dept_parentcode / department linkage sanity check ---');
console.log(db.prepare('SELECT dept_name, dept_parentcode FROM hr_department').all());

db.close();
