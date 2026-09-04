const Database = require('better-sqlite3');
const db = new Database('C:\\Users\\Operations\\Downloads\\TimeNet 1.db', { readonly: true, fileMustExist: true });

const names = ['Khizar', 'Fidaali', 'Bakar', 'Kinza Batool', 'Emma Umer'];
for (const name of names) {
  const rows = db.prepare(`
    SELECT e.id, e.emp_pin, e.emp_firstname, e.emp_lastname, d.dept_name, p.posi_name, e.emp_active
    FROM hr_employee e
    LEFT JOIN hr_department d ON d.id = e.department_id
    LEFT JOIN hr_position p ON p.id = e.position_id
    WHERE e.emp_firstname LIKE ? OR e.emp_lastname LIKE ?
  `).all(`%${name}%`, `%${name}%`);
  console.log(`"${name}":`, rows);
}

db.close();
