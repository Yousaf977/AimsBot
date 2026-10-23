// checkTardySync.js — run this ON THE LIVE SERVER to find out, with 100%
// certainty, whether the deployed code has the tardySync permission fix and
// whether it's actually stored for a given account.
//
// Usage on the server:
//   cd /var/www/aims-bot
//   node checkTardySync.js [username]
//
// Copy this one file to the server (e.g. scp it into /var/www/aims-bot/)
// and run it there — it reads the real admin.js file and the real database
// directly, no network/browser involved, so there's nothing left to guess.

const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const adminJsPath = path.join(ROOT, 'backend/src/routes/admin.js');
const dbPath = path.join(ROOT, 'backend/data/aimsbot.db');
const username = process.argv[2];

console.log('=== 1. Checking the deployed admin.js file ===');
console.log('File checked:', adminJsPath);
if (!fs.existsSync(adminJsPath)) {
  console.log('  ✗ FILE NOT FOUND at that path — wrong path, fix the path above and re-run.');
} else {
  const src = fs.readFileSync(adminJsPath, 'utf8');
  const match = src.match(/const SECTION_KEYS = \[[^\]]*\]/);
  if (!match) {
    console.log('  ✗ Could not find the SECTION_KEYS line at all — this looks like a much older file.');
  } else {
    const hasTardySync = match[0].includes("'tardySync'");
    console.log('  SECTION_KEYS line found:', match[0]);
    console.log(hasTardySync
      ? '  ✓ tardySync IS present — this file has the fix.'
      : '  ✗ tardySync is MISSING — this is the OLD file, the fix was never actually deployed here.');
  }
}

console.log('\n=== 2. Checking the live database directly ===');
console.log('DB checked:', dbPath);
if (!fs.existsSync(dbPath)) {
  console.log('  ✗ DB NOT FOUND at that path — adjust dbPath above to your real data file and re-run.');
} else {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const rows = username
    ? db.prepare('SELECT id, username, permissions FROM admin_users WHERE username = ?').all(username)
    : db.prepare('SELECT id, username, permissions FROM admin_users').all();
  if (rows.length === 0) {
    console.log(username ? `  No admin_users row found for username "${username}".` : '  No admin_users rows at all.');
  }
  for (const r of rows) {
    const perms = JSON.parse(r.permissions || '[]');
    console.log(`  #${r.id} ${r.username}: permissions = ${JSON.stringify(perms)}  ->  tardySync ${perms.includes('tardySync') ? 'IS' : 'is NOT'} stored`);
  }
}

console.log('\n=== 3. Is the running process actually using this file? ===');
console.log('Run separately: pm2 show aims-bot | grep -i "script path\\|uptime"');
console.log('If uptime is older than when you last restarted, the restart did not actually happen.');
