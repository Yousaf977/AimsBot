// services/callsAdmin.js: call-permission request/reply lifecycle. Mirrors
// conversationsInbox.test.js's mock style (overwriting exported service
// functions directly rather than mocking fetch globally).

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-callpermissions-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;

const { db } = require('../src/db');
const whatsapp = require('../src/services/whatsapp');
const callSignaling = require('../src/services/callSignaling');
const callsAdmin = require('../src/services/callsAdmin');

const sentPermissionRequests = [];
whatsapp.sendCallPermissionRequest = async (city, to, bodyText) => {
  sentPermissionRequests.push({ city, to, bodyText });
  return { messages: [{ id: 'mock' }] };
};

const broadcasts = [];
callSignaling.broadcastToOffice = (office, message) => broadcasts.push({ office, message });

const now = Date.now();
db.prepare(
  `INSERT INTO conversations (contact_id, channel, office, stage, data, application_completed, created_at, last_active_at)
   VALUES (?, 'whatsapp', 'Faisalabad', 'MAIN_MENU', '{}', 0, ?, ?)`
).run('+923005551234', now, now);
db.prepare(
  `INSERT INTO conversations (contact_id, channel, office, stage, data, application_completed, created_at, last_active_at)
   VALUES (?, 'whatsapp', 'Lahore', 'MAIN_MENU', '{}', 0, ?, ?)`
).run('+923005559999', now, now);

test.after(() => {
  try {
    fs.unlinkSync(tmpDbPath);
    fs.unlinkSync(`${tmpDbPath}-wal`);
    fs.unlinkSync(`${tmpDbPath}-shm`);
  } catch {
    /* best effort cleanup */
  }
});

test('a contact with no history has permission status "none"', () => {
  assert.deepEqual(callsAdmin.getCallPermissionStatus('+923005551234', 'Faisalabad'), {
    status: 'none',
    isPermanent: false,
    expiresAt: null,
  });
});

test('requesting permission sends the WhatsApp message and marks status "pending"', async () => {
  await callsAdmin.requestCallPermission('+923005551234', 'Faisalabad', {});
  assert.equal(sentPermissionRequests.length, 1);
  assert.equal(sentPermissionRequests[0].city, 'Faisalabad');
  assert.equal(sentPermissionRequests[0].to, '+923005551234');
  assert.equal(callsAdmin.getCallPermissionStatus('+923005551234', 'Faisalabad').status, 'pending');
});

test('a second request within 24 hours is rejected before hitting the Graph API', async () => {
  const before = sentPermissionRequests.length;
  await assert.rejects(
    () => callsAdmin.requestCallPermission('+923005551234', 'Faisalabad', {}),
    /already sent.*24 hours/
  );
  assert.equal(sentPermissionRequests.length, before); // no new Graph API call was made
});

test('a temporary "accept" reply grants permission with an expiry, and broadcasts the update', () => {
  const expiresAtSeconds = Math.floor(Date.now() / 1000) + 7 * 86400;
  callsAdmin.recordPermissionReply('Faisalabad', '+923005551234', {
    response: 'accept',
    is_permanent: false,
    expiration_timestamp: String(expiresAtSeconds),
  });

  const status = callsAdmin.getCallPermissionStatus('+923005551234', 'Faisalabad');
  assert.equal(status.status, 'granted');
  assert.equal(status.isPermanent, false);
  assert.equal(status.expiresAt, expiresAtSeconds * 1000);

  const last = broadcasts[broadcasts.length - 1];
  assert.equal(last.office, 'Faisalabad');
  assert.equal(last.message.type, 'call_permission_updated');
  assert.equal(last.message.status, 'granted');
});

test('a "reject" reply marks status "rejected"', () => {
  callsAdmin.recordPermissionReply('Lahore', '+923005559999', { response: 'reject', is_permanent: false });
  assert.equal(callsAdmin.getCallPermissionStatus('+923005559999', 'Lahore').status, 'rejected');
});

test('a permanent grant never reports "expired" even with a far-past expires_at', () => {
  callsAdmin.recordPermissionReply('Lahore', '+923005559999', {
    response: 'accept',
    is_permanent: true,
    expiration_timestamp: String(Math.floor(Date.now() / 1000) - 100000), // already "past" if it mattered
  });
  const status = callsAdmin.getCallPermissionStatus('+923005559999', 'Lahore');
  assert.equal(status.status, 'granted');
  assert.equal(status.isPermanent, true);
});

test('an expired temporary grant reports status "expired"', () => {
  callsAdmin.recordPermissionReply('Faisalabad', '+923005551234', {
    response: 'accept',
    is_permanent: false,
    expiration_timestamp: String(Math.floor(Date.now() / 1000) - 60), // already expired
  });
  assert.equal(callsAdmin.getCallPermissionStatus('+923005551234', 'Faisalabad').status, 'expired');
});

test('a contact from a different office cannot have its permission checked/requested cross-office', async () => {
  assert.throws(() => callsAdmin.getCallPermissionStatus('+923005551234', 'Lahore'));
  await assert.rejects(() => callsAdmin.requestCallPermission('+923005551234', 'Lahore', {}));
});
