const Database = require('better-sqlite3');
const db = new Database('C:\\Users\\Operations\\Downloads\\TimeNet 1.db', { readonly: true, fileMustExist: true });

console.log('Punch date range:', db.prepare('SELECT MIN(punch_time) AS earliest, MAX(punch_time) AS latest FROM att_punches').get());
console.log('August 2026 punch count:', db.prepare(`SELECT COUNT(*) AS n FROM att_punches WHERE punch_time LIKE '2026-08%'`).get());
console.log('Distinct employees with Aug 2026 punches:', db.prepare(`SELECT COUNT(DISTINCT employee_id) AS n FROM att_punches WHERE punch_time LIKE '2026-08%'`).get());
console.log('Punch counts by month (last 6):');
console.log(db.prepare(`SELECT substr(punch_time,1,7) AS ym, COUNT(*) AS n FROM att_punches GROUP BY ym ORDER BY ym DESC LIMIT 6`).all());

db.close();
