const Database = require('better-sqlite3');
const db = new Database('C:\\Users\\Operations\\Downloads\\TimeNet 1.db', { readonly: true, fileMustExist: true });
for (const d of ['2026-08-11', '2026-08-12', '2026-08-13', '2026-08-14']) {
  console.log(d, db.prepare(`SELECT COUNT(*) AS n FROM att_punches WHERE punch_time LIKE ?`).get(`${d}%`));
}
console.log('Max punch_time overall:', db.prepare('SELECT MAX(punch_time) AS latest FROM att_punches WHERE punch_time < "2027-01-01"').get());
db.close();
