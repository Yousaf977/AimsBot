const Database = require('better-sqlite3');
const db = new Database('C:\\Users\\Operations\\Downloads\\TimeNet 1.db', { readonly: true, fileMustExist: true });

// Check Muhammad Khizar (emp_pin 32) - full August punch list, in order
const emp = db.prepare("SELECT id FROM hr_employee WHERE emp_pin = '32'").get();
console.log('Khizar employee_id:', emp.id);
const punches = db.prepare(`
  SELECT punch_time FROM att_punches WHERE employee_id = ? AND punch_time LIKE '2026-08%' ORDER BY punch_time
`).all(emp.id);
console.log(punches.map(p => p.punch_time));

db.close();
