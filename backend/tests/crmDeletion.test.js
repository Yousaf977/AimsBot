// Deleting a conversation or a lead is permanent CRM data destruction -
// admin-only, no exceptions, even for an HR account viewing its own office's
// data. Covers both the service-level cascade (conversation delete also
// clears message_logs/calls/call_permissions so nothing orphaned lingers)
// and the HTTP-level admin-only enforcement.

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-crmdeletion-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;
process.env.GROQ_API_KEY = '';
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'admin-pw-for-deletion-test';

const { db } = require('../src/db');
const hrUsers = require('../src/services/hrUsers');
const conversationsAdmin = require('../src/services/conversationsAdmin');
const leadsService = require('../src/services/leads');
const googleSheets = require('../src/services/googleSheets');

const deletedSheetRows = [];
googleSheets.deleteLeadRow = async (city, phone) => {
  deletedSheetRows.push({ city, phone });
};

hrUsers.createUser({ username: 'faisalabad_hr', password: 'fsd-pass-123', office: 'Faisalabad' });

function seedConversation(contactId, office) {
  const now = Date.now();
  db.prepare(
    `INSERT INTO conversations (contact_id, channel, office, stage, data, application_completed, created_at, last_active_at)
     VALUES (?, 'whatsapp', ?, 'MAIN_MENU', '{}', 0, ?, ?)`
  ).run(contactId, office, now, now);
  db.prepare(`INSERT INTO message_logs (ts, office, phone, direction, message) VALUES (?, ?, ?, 'in', 'hi')`).run(now, office, contactId);
  db.prepare(
    `INSERT INTO calls (wa_call_id, office, contact_id, direction, status, started_at, created_at) VALUES (?, ?, ?, 'inbound', 'ended', ?, ?)`
  ).run(`wacid.${contactId}`, office, contactId, now, now);
  db.prepare(
    `INSERT INTO call_permissions (office, contact_id, status, request_log, updated_at) VALUES (?, ?, 'granted', '[]', ?)`
  ).run(office, contactId, now);
}

test.after(() => {
  try {
    fs.unlinkSync(tmpDbPath);
    fs.unlinkSync(`${tmpDbPath}-wal`);
    fs.unlinkSync(`${tmpDbPath}-shm`);
  } catch {
    /* best effort cleanup */
  }
});

test('deleteConversation removes the conversation AND its message_logs/calls/call_permissions - nothing orphaned', async () => {
  seedConversation('+923001112222', 'Faisalabad');

  await conversationsAdmin.deleteConversation('+923001112222');

  assert.equal(db.prepare('SELECT 1 FROM conversations WHERE contact_id = ?').get('+923001112222'), undefined);
  assert.equal(db.prepare('SELECT 1 FROM message_logs WHERE phone = ?').get('+923001112222'), undefined);
  assert.equal(db.prepare('SELECT 1 FROM calls WHERE contact_id = ?').get('+923001112222'), undefined);
  assert.equal(db.prepare('SELECT 1 FROM call_permissions WHERE contact_id = ?').get('+923001112222'), undefined);
});

test('deleteConversation on a nonexistent contact throws, not a silent no-op', async () => {
  await assert.rejects(() => conversationsAdmin.deleteConversation('+923009998888'));
});

// --- New: deleting a conversation/social chat cascades to its lead(s) too --
// (Leads tab, Scheduled Interviews, and the Analytics Dashboard all read
// straight from the `leads` table, so this one delete clears all three.)

test('deleting a WhatsApp conversation also deletes its matching lead (phone === contact_id), and its Sheet row', async () => {
  const contactId = '+923001119999';
  seedConversation(contactId, 'Faisalabad');
  const now = Date.now();
  db.prepare(
    `INSERT INTO leads (phone, channel, name, living_city, interview_date, created_at, updated_at)
     VALUES (?, 'whatsapp', 'Cascade Candidate', 'Faisalabad', ?, ?, ?)`
  ).run(contactId, now, now, now);

  deletedSheetRows.length = 0;
  await conversationsAdmin.deleteConversation(contactId);

  assert.equal(db.prepare('SELECT 1 FROM leads WHERE phone = ?').get(contactId), undefined);
  assert.deepEqual(deletedSheetRows, [{ city: 'Faisalabad', phone: contactId }]);
});

test('deleting a WhatsApp conversation removes ALL of that candidate\'s leads, even ones filed under a different living_city, and their Sheet rows too', async () => {
  const contactId = '+923001118888';
  seedConversation(contactId, 'Faisalabad');
  const now = Date.now();
  // A candidate can have one row PER city applied under (UNIQUE(phone, living_city)) -
  // e.g. re-applied after picking a different city - both belong to this same contact.
  db.prepare(
    `INSERT INTO leads (phone, channel, name, living_city, created_at, updated_at) VALUES (?, 'whatsapp', 'A', 'Faisalabad', ?, ?)`
  ).run(contactId, now, now);
  db.prepare(
    `INSERT INTO leads (phone, channel, name, living_city, created_at, updated_at) VALUES (?, 'whatsapp', 'A', 'Lahore', ?, ?)`
  ).run(contactId, now, now);

  deletedSheetRows.length = 0;
  await conversationsAdmin.deleteConversation(contactId);

  assert.deepEqual(db.prepare('SELECT 1 FROM leads WHERE phone = ?').all(contactId), []);
  assert.deepEqual(
    deletedSheetRows.sort((a, b) => a.city.localeCompare(b.city)),
    [{ city: 'Faisalabad', phone: contactId }, { city: 'Lahore', phone: contactId }]
  );
});

test('deleting an Instagram/Messenger conversation deletes the lead filed under the candidate\'s TYPED phone number, not the contact_id', async () => {
  const contactId = 'instagram:igsid_cascade_1';
  const typedPhone = '+923004445555';
  const now = Date.now();
  db.prepare(
    `INSERT INTO conversations (contact_id, channel, office, stage, data, application_completed, created_at, last_active_at)
     VALUES (?, 'instagram', NULL, 'IDLE', ?, 0, ?, ?)`
  ).run(contactId, JSON.stringify({ phone: typedPhone, profileUsername: 'someuser' }), now, now);
  db.prepare(
    `INSERT INTO leads (phone, channel, name, living_city, created_at, updated_at) VALUES (?, 'instagram', 'IG Candidate', 'Faisalabad', ?, ?)`
  ).run(typedPhone, now, now);

  await conversationsAdmin.deleteConversation(contactId);

  assert.equal(db.prepare('SELECT 1 FROM conversations WHERE contact_id = ?').get(contactId), undefined);
  assert.equal(db.prepare('SELECT 1 FROM leads WHERE phone = ?').get(typedPhone), undefined, 'the lead filed under the typed phone must be gone too');
});

test('deleting a conversation that never completed an application (no matching lead) does not throw', async () => {
  const contactId = '+923001117777';
  seedConversation(contactId, 'Faisalabad');
  await assert.doesNotReject(() => conversationsAdmin.deleteConversation(contactId));
});

test('deleting a conversation never touches a DIFFERENT candidate\'s lead', async () => {
  const contactId = '+923001116666';
  const otherPhone = '+923009990001';
  seedConversation(contactId, 'Faisalabad');
  const now = Date.now();
  db.prepare(
    `INSERT INTO leads (phone, channel, name, living_city, created_at, updated_at) VALUES (?, 'whatsapp', 'Untouched', 'Faisalabad', ?, ?)`
  ).run(otherPhone, now, now);

  await conversationsAdmin.deleteConversation(contactId);

  assert.ok(db.prepare('SELECT 1 FROM leads WHERE phone = ?').get(otherPhone), "a different candidate's lead must be untouched");
});

test('a Sheets deletion failure does not block the local lead delete - best effort only', async () => {
  const contactId = '+923001115555';
  seedConversation(contactId, 'Faisalabad');
  const now = Date.now();
  db.prepare(
    `INSERT INTO leads (phone, channel, name, living_city, created_at, updated_at) VALUES (?, 'whatsapp', 'A', 'Faisalabad', ?, ?)`
  ).run(contactId, now, now);

  const original = googleSheets.deleteLeadRow;
  googleSheets.deleteLeadRow = async () => {
    throw new Error('Sheets is temporarily down');
  };
  try {
    await assert.doesNotReject(() => conversationsAdmin.deleteConversation(contactId));
  } finally {
    googleSheets.deleteLeadRow = original;
  }
  assert.equal(db.prepare('SELECT 1 FROM leads WHERE phone = ?').get(contactId), undefined);
});

test('deleteLead removes the lead row and throws for a nonexistent id', () => {
  const now = Date.now();
  const info = db.prepare(
    `INSERT INTO leads (phone, channel, name, living_city, created_at, updated_at) VALUES (?, 'whatsapp', ?, ?, ?, ?)`
  ).run('+923003334444', 'Delete Me', 'Faisalabad', now, now);

  leadsService.deleteLead(info.lastInsertRowid);
  assert.equal(db.prepare('SELECT 1 FROM leads WHERE id = ?').get(info.lastInsertRowid), undefined);

  assert.throws(() => leadsService.deleteLead(999999));
});

// --- HTTP: admin-only enforcement, no exceptions for HR ---------------------

const express = require('express');
const { adminAuth } = require('../src/routes/adminAuth');
const adminRouter = require('../src/routes/admin');

const app = express();
app.use(express.json());
app.use('/api/admin', adminAuth, adminRouter);

let server;
let baseUrl;

test.before(async () => {
  server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

function authHeader(user, pass) {
  return { Authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}` };
}

test('HR gets 403 trying to delete a conversation - even one that belongs to their own office', async () => {
  seedConversation('+923005556666', 'Faisalabad');

  const res = await fetch(`${baseUrl}/api/admin/conversations/${encodeURIComponent('+923005556666')}`, {
    method: 'DELETE',
    headers: authHeader('faisalabad_hr', 'fsd-pass-123'),
  });
  assert.equal(res.status, 403);
  // Still there - the 403 actually blocked the delete, not just the response.
  assert.ok(db.prepare('SELECT 1 FROM conversations WHERE contact_id = ?').get('+923005556666'));
});

test('admin CAN delete a conversation over HTTP', async () => {
  const res = await fetch(`${baseUrl}/api/admin/conversations/${encodeURIComponent('+923005556666')}`, {
    method: 'DELETE',
    headers: authHeader('admin', 'admin-pw-for-deletion-test'),
  });
  assert.equal(res.status, 200);
  assert.equal(db.prepare('SELECT 1 FROM conversations WHERE contact_id = ?').get('+923005556666'), undefined);
});

test('DELETE /conversations/:contactId for an unknown contact returns 404', async () => {
  const res = await fetch(`${baseUrl}/api/admin/conversations/${encodeURIComponent('+923000000000')}`, {
    method: 'DELETE',
    headers: authHeader('admin', 'admin-pw-for-deletion-test'),
  });
  assert.equal(res.status, 404);
});

test('HR gets 403 trying to delete a lead', async () => {
  const now = Date.now();
  const info = db.prepare(
    `INSERT INTO leads (phone, channel, name, living_city, created_at, updated_at) VALUES (?, 'whatsapp', ?, ?, ?, ?)`
  ).run('+923007778888', 'HR Cannot Delete Me', 'Faisalabad', now, now);

  const res = await fetch(`${baseUrl}/api/admin/leads/${info.lastInsertRowid}`, {
    method: 'DELETE',
    headers: authHeader('faisalabad_hr', 'fsd-pass-123'),
  });
  assert.equal(res.status, 403);
  assert.ok(db.prepare('SELECT 1 FROM leads WHERE id = ?').get(info.lastInsertRowid));
});

test('admin CAN delete a lead over HTTP', async () => {
  const now = Date.now();
  const info = db.prepare(
    `INSERT INTO leads (phone, channel, name, living_city, created_at, updated_at) VALUES (?, 'whatsapp', ?, ?, ?, ?)`
  ).run('+923009990000', 'Admin Deletes Me', 'Faisalabad', now, now);

  const res = await fetch(`${baseUrl}/api/admin/leads/${info.lastInsertRowid}`, {
    method: 'DELETE',
    headers: authHeader('admin', 'admin-pw-for-deletion-test'),
  });
  assert.equal(res.status, 200);
  assert.equal(db.prepare('SELECT 1 FROM leads WHERE id = ?').get(info.lastInsertRowid), undefined);
});

test('DELETE /leads/:id for an unknown id returns 404', async () => {
  const res = await fetch(`${baseUrl}/api/admin/leads/999999`, {
    method: 'DELETE',
    headers: authHeader('admin', 'admin-pw-for-deletion-test'),
  });
  assert.equal(res.status, 404);
});
