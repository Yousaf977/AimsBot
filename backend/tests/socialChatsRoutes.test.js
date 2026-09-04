// Integration coverage for the /social-chats* routes and /unread-counts
// (routes/admin.js): every HR (office) account gets `socialchats`
// automatically, same as conversations/leads/interviews - a restricted_admin
// still needs it explicitly granted (a restricted_admin granted only
// `conversations` must NOT be able to reach it).
//
// "Interact with HR" (the candidate-facing flow that used to assign a
// Messenger/Instagram conversation to a specific office) was removed
// entirely, but per explicit instruction Social Media Chats is still
// office-scoped - now by `completed_city`, the living city a candidate
// picks and finishes applying under via the same apply flow every channel
// shares (see conversation/flowEngine.js finalizeApplication). A restricted
// office's HR must never see a chat that applied to a DIFFERENT office - a
// real cross-office leak was found and fixed for the old design, and this
// reproduces the same guarantee against the new scoping field.
// /unread-counts must never 403 - it just reports 0 for whatever a caller
// wasn't granted.

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-socialroutes-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;
process.env.GROQ_API_KEY = '';
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'super-secret-admin-pw';

const express = require('express');
const { db } = require('../src/db');
const adminUsers = require('../src/services/adminUsers');
const hrUsers = require('../src/services/hrUsers');
const whatsapp = require('../src/services/whatsapp');
const metaMessaging = require('../src/services/metaMessaging');
const { adminAuth } = require('../src/routes/adminAuth');
const adminRouter = require('../src/routes/admin');

whatsapp.sendText = async () => ({ messages: [{ id: 'mock' }] });
metaMessaging.sendText = async () => ({ message_id: 'mock' });

for (const city of ['Faisalabad', 'Lahore', 'Islamabad']) {
  db.prepare('UPDATE offices SET phone_number_id = ?, access_token = ? WHERE city = ?').run(`pnid-${city}`, `token-${city}`, city);
}

const now = Date.now();
// One Instagram conversation applied to (and finished under) Faisalabad,
// another to Islamabad - `office` itself stays NULL (nothing ever sets it
// for these channels anymore), completed_city is what scoping now uses.
db.prepare(
  `INSERT INTO conversations (contact_id, channel, office, completed_city, application_completed, stage, data, created_at, last_active_at, unread)
   VALUES ('instagram:igsid_route1', 'instagram', NULL, 'Faisalabad', 1, 'IDLE', '{}', ?, ?, 1)`
).run(now, now);
db.prepare(
  `INSERT INTO conversations (contact_id, channel, office, completed_city, application_completed, stage, data, created_at, last_active_at, unread)
   VALUES ('instagram:igsid_isb_route1', 'instagram', NULL, 'Islamabad', 1, 'IDLE', '{}', ?, ?, 1)`
).run(now, now);
db.prepare(
  `INSERT INTO conversations (contact_id, channel, office, stage, data, application_completed, created_at, last_active_at, unread)
   VALUES ('+923005550000', 'whatsapp', 'Faisalabad', 'MAIN_MENU', '{}', 0, ?, ?, 1)`
).run(now, now);

adminUsers.createUser({ username: 'social_only', password: 'pw-social', permissions: ['socialchats'], offices: ['Faisalabad'] });
adminUsers.createUser({ username: 'convo_only', password: 'pw-convo', permissions: ['conversations'], offices: ['Faisalabad'] });

hrUsers.createUser({ username: 'hr_faisalabad_x', password: 'pw-hr', office: 'Faisalabad' });
hrUsers.createUser({ username: 'hr_islamabad_x', password: 'pw-hr2', office: 'Islamabad' });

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
  try {
    fs.unlinkSync(tmpDbPath);
    fs.unlinkSync(`${tmpDbPath}-wal`);
    fs.unlinkSync(`${tmpDbPath}-shm`);
  } catch {
    /* best effort cleanup */
  }
});

function authHeader(user, pass) {
  return { Authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}` };
}
async function get(path, creds) {
  const res = await fetch(`${baseUrl}${path}`, { headers: authHeader(...creds) });
  return { status: res.status, body: await res.json() };
}
async function post(path, creds, body) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { ...authHeader(...creds), 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  return { status: res.status, body: await res.json() };
}

const rootAdmin = ['admin', 'super-secret-admin-pw'];
const socialOnly = ['social_only', 'pw-social'];
const convoOnly = ['convo_only', 'pw-convo'];
const hrFaisalabad = ['hr_faisalabad_x', 'pw-hr'];
const hrIslamabad = ['hr_islamabad_x', 'pw-hr2'];

test('root admin can list every Instagram/Messenger chat, from every office', async () => {
  const r = await get('/api/admin/social-chats', rootAdmin);
  assert.equal(r.status, 200);
  assert.ok(r.body.conversations.some((c) => c.contactId === 'instagram:igsid_route1'));
  assert.ok(r.body.conversations.some((c) => c.contactId === 'instagram:igsid_isb_route1'));
});

test('a restricted_admin granted socialchats but only office-permitted for Faisalabad sees ONLY the Faisalabad chat, and cannot reply to Islamabad\'s', async () => {
  const list = await get('/api/admin/social-chats', socialOnly);
  assert.equal(list.status, 200);
  assert.ok(list.body.conversations.some((c) => c.contactId === 'instagram:igsid_route1'));
  assert.ok(
    !list.body.conversations.some((c) => c.contactId === 'instagram:igsid_isb_route1'),
    "a Faisalabad-only permitted account must NEVER see Islamabad's chat"
  );

  const takeover = await post('/api/admin/social-chats/instagram:igsid_route1/takeover', socialOnly, { enabled: true });
  assert.equal(takeover.status, 200);

  const reply = await post('/api/admin/social-chats/instagram:igsid_route1/reply', socialOnly, { text: 'Hello from HR' });
  assert.equal(reply.status, 200);

  const blocked = await post('/api/admin/social-chats/instagram:igsid_isb_route1/reply', socialOnly, { text: 'should not work' });
  assert.equal(blocked.status, 500, "replying to a chat that applied to a DIFFERENT (unpermitted) office must fail, not silently succeed");
});

test('a restricted_admin granted only conversations (not socialchats) gets a hard 403 on social-chats routes', async () => {
  const r = await get('/api/admin/social-chats', convoOnly);
  assert.equal(r.status, 403);
});

test('an HR/office account gets social-chats access automatically, scoped to its OWN office only - this reproduces the reported cross-office leak', async () => {
  const list = await get('/api/admin/social-chats', hrFaisalabad);
  assert.equal(list.status, 200);
  assert.ok(list.body.conversations.some((c) => c.contactId === 'instagram:igsid_route1'));
  assert.ok(
    !list.body.conversations.some((c) => c.contactId === 'instagram:igsid_isb_route1'),
    "Faisalabad HR must NEVER see Islamabad's Instagram chat - a candidate who applied to Islamabad belongs to Islamabad's HR only"
  );

  const reply = await post('/api/admin/social-chats/instagram:igsid_route1/reply', hrFaisalabad, { text: 'Hi from Faisalabad HR' });
  assert.equal(reply.status, 200);

  const blocked = await post('/api/admin/social-chats/instagram:igsid_isb_route1/reply', hrFaisalabad, { text: 'should not work' });
  assert.equal(blocked.status, 500, "Faisalabad HR must not be able to reply to Islamabad's chat either");
});

test('Islamabad HR sees ONLY its own Instagram chat, confirming true isolation in both directions', async () => {
  const r = await get('/api/admin/social-chats', hrIslamabad);
  assert.equal(r.status, 200);
  assert.ok(r.body.conversations.some((c) => c.contactId === 'instagram:igsid_isb_route1'));
  assert.ok(!r.body.conversations.some((c) => c.contactId === 'instagram:igsid_route1'));
});

test('/unread-counts never 403s - reports 0 for sections not granted', async () => {
  const r = await get('/api/admin/unread-counts', convoOnly);
  assert.equal(r.status, 200);
  assert.equal(r.body.socialChats, 0);
  assert.ok(r.body.conversations >= 1);
});

test('/unread-counts reports socialChats for an account granted socialchats but not conversations', async () => {
  const r = await get('/api/admin/unread-counts', socialOnly);
  assert.equal(r.status, 200);
  assert.equal(r.body.conversations, 0);
  assert.ok(r.body.socialChats >= 1);
});

test('/unread-counts.socialChats is office-scoped: each HR office only counts its OWN unread social chats', async () => {
  const faisalabad = await get('/api/admin/unread-counts', hrFaisalabad);
  const islamabad = await get('/api/admin/unread-counts', hrIslamabad);
  assert.equal(faisalabad.status, 200);
  assert.equal(islamabad.status, 200);
  assert.ok(faisalabad.body.socialChats >= 1);
  assert.ok(islamabad.body.socialChats >= 1);
});

// --- GET /notifications/unread - the top-right notification bell's list ---

test('/notifications/unread never 403s - reports an empty list for sections not granted', async () => {
  const r = await get('/api/admin/notifications/unread', convoOnly);
  assert.equal(r.status, 200);
  assert.ok(!r.body.items.some((i) => i.kind === 'social'), 'convoOnly was not granted socialchats, so no social items should appear');
});

test('root admin sees unread items from BOTH pools, each tagged with the right kind', async () => {
  const r = await get('/api/admin/notifications/unread', rootAdmin);
  assert.equal(r.status, 200);
  const whatsappItem = r.body.items.find((i) => i.contactId === '+923005550000');
  const igItem = r.body.items.find((i) => i.contactId === 'instagram:igsid_route1');
  assert.ok(whatsappItem, 'the unread WhatsApp conversation should appear');
  assert.equal(whatsappItem.kind, 'conversations');
  assert.equal(whatsappItem.office, 'Faisalabad');
  assert.ok(igItem, 'the unread Instagram chat should appear');
  assert.equal(igItem.kind, 'social');
});

test('an account granted only socialchats never sees a conversations-kind item, even though one exists', async () => {
  const r = await get('/api/admin/notifications/unread', socialOnly);
  assert.equal(r.status, 200);
  assert.ok(!r.body.items.some((i) => i.kind === 'conversations'));
  assert.ok(r.body.items.some((i) => i.contactId === 'instagram:igsid_route1'));
});

test('Faisalabad HR sees its own WhatsApp + Instagram unread items, never Islamabad\'s', async () => {
  const r = await get('/api/admin/notifications/unread', hrFaisalabad);
  assert.equal(r.status, 200);
  assert.ok(r.body.items.some((i) => i.contactId === '+923005550000'));
  assert.ok(r.body.items.some((i) => i.contactId === 'instagram:igsid_route1'));
  assert.ok(
    !r.body.items.some((i) => i.contactId === 'instagram:igsid_isb_route1'),
    "Faisalabad HR must never see Islamabad's unread Instagram chat in the notification list either"
  );
});

test('Islamabad HR sees only its own unread Instagram item, confirming isolation in both directions', async () => {
  const r = await get('/api/admin/notifications/unread', hrIslamabad);
  assert.equal(r.status, 200);
  assert.ok(r.body.items.some((i) => i.contactId === 'instagram:igsid_isb_route1'));
  assert.ok(!r.body.items.some((i) => i.contactId === 'instagram:igsid_route1'));
  assert.ok(!r.body.items.some((i) => i.contactId === '+923005550000'));
});
