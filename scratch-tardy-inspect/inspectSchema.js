// inspectSchema.js - Standalone, one-off diagnostic script. NOT connected to
// the main aimsbot app. Purpose: confirm what tables/columns actually exist
// in a real TimeNet.db file before any real attendance-calculation logic is
// designed against guessed schema. Opens the file strictly read-only -
// never writes to or modifies it.
//
// Usage: node inspectSchema.js

const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');
const os = require('os');

// Searched in this exact order - the first one that exists wins.
const CANDIDATE_PATHS = [
  'C:\\Program Files (x86)\\ZKBio Time.Net\\TimeNet.db',
  'C:\\Program Files\\ZKBio Time.Net\\TimeNet.db',
  'C:\\ZKBio Time.Net\\TimeNet.db',
  path.join(os.homedir(), 'Downloads', 'TimeNet.db'),
  path.join(os.homedir(), 'Desktop', 'TimeNet.db'),
  path.join(os.homedir(), 'Documents', 'TimeNet.db'),
];

function findDbPath() {
  for (const candidate of CANDIDATE_PATHS) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function main() {
  const dbPath = findDbPath();

  if (!dbPath) {
    console.error('Could not find TimeNet.db in any of these locations:');
    for (const candidate of CANDIDATE_PATHS) {
      console.error(`  - ${candidate}`);
    }
    process.exit(1);
  }

  console.log(`Found TimeNet.db at: ${dbPath}\n`);

  // readonly + fileMustExist: this script must NEVER write to or modify the
  // live attendance database, even by accident.
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });

  let tables;
  try {
    tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all();
  } catch (err) {
    console.error('Failed to list tables:', err.message);
    process.exit(1);
  }

  if (tables.length === 0) {
    console.log('No tables found in this database.');
    db.close();
    return;
  }

  console.log(`Found ${tables.length} table(s):\n`);
  for (const { name: tableName } of tables) {
    console.log('='.repeat(70));
    console.log(`TABLE: ${tableName}`);
    console.log('='.repeat(70));

    try {
      const columns = db.prepare(`PRAGMA table_info(${tableName})`).all();
      console.log('Columns:');
      for (const col of columns) {
        console.log(`  - ${col.name} (${col.type})${col.pk ? ' [PRIMARY KEY]' : ''}${col.notnull ? ' NOT NULL' : ''}`);
      }
    } catch (err) {
      console.error(`  Failed to read columns for ${tableName}: ${err.message}`);
    }

    try {
      const sample = db.prepare(`SELECT * FROM ${tableName} LIMIT 1`).get();
      console.log('\nSample row:');
      console.log(sample ? JSON.stringify(sample, null, 2) : '  (table is empty)');
    } catch (err) {
      console.error(`  Failed to read a sample row from ${tableName}: ${err.message}`);
    }

    try {
      const { count } = db.prepare(`SELECT COUNT(*) AS count FROM ${tableName}`).get();
      console.log(`\nRow count: ${count}`);
    } catch (err) {
      console.error(`  Failed to count rows in ${tableName}: ${err.message}`);
    }

    console.log('');
  }

  db.close();
  console.log('Done. Copy this entire output and share it back before we design any queries.');
}

main();
