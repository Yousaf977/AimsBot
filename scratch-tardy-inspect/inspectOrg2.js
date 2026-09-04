const Database = require('better-sqlite3');
const db = new Database('C:\\Users\\Operations\\Downloads\\TimeNet 1.db', { readonly: true, fileMustExist: true });

console.log('--- hr_department ---');
console.log(db.prepare('SELECT id, dept_name, dept_parentcode FROM hr_department').all());

console.log('\n--- hr_position ---');
console.log(db.prepare('SELECT id, posi_name FROM hr_position').all());

console.log('\n--- hr_employee sample (first 10) ---');
console.log(db.prepare('SELECT id, emp_pin, emp_firstname, emp_lastname, department_id, position_id, emp_active, emp_hiredate FROM hr_employee LIMIT 10').all());

console.log('\n--- employees per department ---');
console.log(db.prepare(`
  SELECT d.dept_name, COUNT(*) AS n
  FROM hr_employee e LEFT JOIN hr_department d ON d.id = e.department_id
  GROUP BY d.dept_name
`).all());

console.log('\n--- search for named individuals ---');
for (const name of ['Khizer', 'Fida', 'Abubakar', 'Kinza', 'Emma']) {
  const rows = db.prepare(`SELECT id, emp_pin, emp_firstname, emp_lastname, department_id, position_id FROM hr_employee WHERE emp_firstname LIKE ? OR emp_lastname LIKE ?`).all(`%${name}%`, `%${name}%`);
  console.log(`${name}:`, rows);
}

console.log('\n--- sample punches (first 5) ---');
console.log(db.prepare('SELECT employee_id, punch_time, workstate, punch_type FROM att_punches LIMIT 5').all());

console.log('\n--- distinct workstate/punch_type values seen ---');
console.log('workstate:', db.prepare('SELECT DISTINCT workstate FROM att_punches').all());
console.log('punch_type:', db.prepare('SELECT DISTINCT punch_type FROM att_punches').all());

db.close();
