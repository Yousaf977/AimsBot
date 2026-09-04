// Covers services/metaMessaging.js's sendAttachment - used by
// conversationsAdmin.sendHumanMediaReply to send images/documents to
// Instagram/Messenger from the dashboard (see conversationsInbox.test.js for
// the end-to-end escalation-to-office-inbox coverage).

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-metamessaging-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;

const { setConfig } = require('../src/db');
const metaMessaging = require('../src/services/metaMessaging');

setConfig('messenger_page_access_token', 'fsd-page-token');
setConfig('instagram_access_token', 'fsd-ig-token');

test.after(() => {
  try {
    fs.unlinkSync(tmpDbPath);
    fs.unlinkSync(`${tmpDbPath}-wal`);
    fs.unlinkSync(`${tmpDbPath}-shm`);
  } catch {
    /* best effort cleanup */
  }
});

test('sendAttachment posts the right payload shape and maps "document" to the Send API\'s "file" type', async (t) => {
  let capturedUrl;
  let capturedBody;
  t.mock.method(global, 'fetch', async (url, options) => {
    capturedUrl = url;
    capturedBody = JSON.parse(options.body);
    return { ok: true, json: async () => ({ message_id: 'mid.123' }) };
  });

  const result = await metaMessaging.sendAttachment('messenger', 'psid999', {
    url: 'https://example.ngrok-free.dev/api/media/abc?type=document&name=cv.pdf',
    type: 'document',
  });

  assert.equal(result.message_id, 'mid.123');
  assert.match(capturedUrl, /graph\.facebook\.com/);
  assert.equal(capturedBody.recipient.id, 'psid999');
  assert.equal(capturedBody.message.attachment.type, 'file'); // "document" -> "file"
  assert.equal(capturedBody.message.attachment.payload.url, 'https://example.ngrok-free.dev/api/media/abc?type=document&name=cv.pdf');
  assert.equal(capturedBody.message.attachment.payload.is_reusable, false);
});

test('sendAttachment passes "image" straight through unchanged, and uses the Instagram host for that channel', async (t) => {
  let capturedUrl;
  let capturedBody;
  t.mock.method(global, 'fetch', async (url, options) => {
    capturedUrl = url;
    capturedBody = JSON.parse(options.body);
    return { ok: true, json: async () => ({ message_id: 'mid.456' }) };
  });

  await metaMessaging.sendAttachment('instagram', 'igsid555', {
    url: 'https://example.ngrok-free.dev/api/media/xyz?type=image',
    type: 'image',
  });

  assert.match(capturedUrl, /graph\.instagram\.com/);
  assert.equal(capturedBody.message.attachment.type, 'image');
});

test('sendAttachment throws a clear error when Meta rejects the request', async (t) => {
  t.mock.method(global, 'fetch', async () => ({
    ok: false,
    status: 400,
    json: async () => ({ error: { message: 'Invalid attachment URL' } }),
  }));

  await assert.rejects(
    () => metaMessaging.sendAttachment('messenger', 'psid999', { url: 'https://bad', type: 'image' }),
    /Invalid attachment URL/
  );
});

test('getProfile returns Instagram\'s username field (its real @handle)', async (t) => {
  let capturedUrl;
  t.mock.method(global, 'fetch', async (url) => {
    capturedUrl = url;
    return { ok: true, json: async () => ({ username: 'real_handle_99', name: 'Real Name' }) };
  });

  const profile = await metaMessaging.getProfile('instagram', 'igsid777');
  assert.equal(profile.username, 'real_handle_99');
  assert.match(capturedUrl, /graph\.instagram\.com/);
  assert.match(capturedUrl, /fields=username,name/);
});

test('getProfile falls back to Messenger\'s "name" field (no username concept there)', async (t) => {
  t.mock.method(global, 'fetch', async () => ({ ok: true, json: async () => ({ name: 'Facebook Display Name' }) }));

  const profile = await metaMessaging.getProfile('messenger', 'psid888');
  assert.equal(profile.username, null);
  assert.equal(profile.name, 'Facebook Display Name');
});

test('getProfile returns null (never throws) when Meta rejects the request or no token is configured', async (t) => {
  t.mock.method(global, 'fetch', async () => ({ ok: false, status: 400, json: async () => ({ error: { message: 'bad' } }) }));
  assert.equal(await metaMessaging.getProfile('messenger', 'psid888'), null);

  const { setConfig } = require('../src/db');
  setConfig('instagram_access_token', '');
  assert.equal(await metaMessaging.getProfile('instagram', 'igsid1'), null);
  setConfig('instagram_access_token', 'fsd-ig-token');
});

test('sendCommentReply posts to Facebook\'s /comments endpoint, and Instagram\'s /replies endpoint', async (t) => {
  let capturedUrl;
  let capturedBody;
  t.mock.method(global, 'fetch', async (url, options) => {
    capturedUrl = url;
    capturedBody = JSON.parse(options.body);
    return { ok: true, json: async () => ({ id: 'reply123' }) };
  });

  await metaMessaging.sendCommentReply('messenger', 'comment999', 'Our working hours are 3pm-12am.');
  assert.match(capturedUrl, /graph\.facebook\.com.*comment999\/comments$/);
  assert.equal(capturedBody.message, 'Our working hours are 3pm-12am.');

  await metaMessaging.sendCommentReply('instagram', 'igcomment555', 'We are hiring!');
  assert.match(capturedUrl, /graph\.instagram\.com.*igcomment555\/replies$/);
});

test('sendCommentReply throws a clear error when Meta rejects the request', async (t) => {
  t.mock.method(global, 'fetch', async () => ({
    ok: false,
    status: 400,
    json: async () => ({ error: { message: 'Comments have been disabled' } }),
  }));
  await assert.rejects(() => metaMessaging.sendCommentReply('messenger', 'comment999', 'hi'), /Comments have been disabled/);
});

test('sendPrivateReply posts to the /private_replies endpoint using only the comment id', async (t) => {
  let capturedUrl;
  let capturedBody;
  t.mock.method(global, 'fetch', async (url, options) => {
    capturedUrl = url;
    capturedBody = JSON.parse(options.body);
    return { ok: true, json: async () => ({ message_id: 'mid.private1' }) };
  });

  const result = await metaMessaging.sendPrivateReply('instagram', 'igcomment777', 'Welcome to Aims Technologies!');
  assert.equal(result.message_id, 'mid.private1');
  assert.match(capturedUrl, /graph\.instagram\.com.*igcomment777\/private_replies$/);
  assert.equal(capturedBody.message, 'Welcome to Aims Technologies!');
});

test('sendPrivateReply throws a clear error when Meta rejects the request (e.g. Private Replies not enabled)', async (t) => {
  t.mock.method(global, 'fetch', async () => ({
    ok: false,
    status: 400,
    json: async () => ({ error: { message: 'Private replies are not enabled for this Page' } }),
  }));
  await assert.rejects(
    () => metaMessaging.sendPrivateReply('messenger', 'comment999', 'hi'),
    /Private replies are not enabled/
  );
});
