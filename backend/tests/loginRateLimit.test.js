// The admin login (adminAuth.js) is reachable from the public internet (the
// same ngrok tunnel exposing the webhook also exposes /api/admin), so
// repeated failed Basic Auth attempts from the same source must eventually
// get throttled, not accepted at full speed forever.

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-loginrate-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;
process.env.GROQ_API_KEY = '';
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'super-secret-admin-pw';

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
async function get(creds) {
  const res = await fetch(`${baseUrl}/api/admin/me`, { headers: authHeader(...creds) });
  return res.status;
}

test('after enough failed attempts from the same client, further attempts (even correct ones) get 429', async () => {
  for (let i = 0; i < 10; i++) {
    const status = await get(['admin', `wrong-pw-${i}`]);
    assert.equal(status, 401, `attempt ${i} should still be a plain 401`);
  }
  // The 11th failure onward should be rate-limited...
  const limited = await get(['admin', 'still-wrong']);
  assert.equal(limited, 429);

  // ...and the REAL password is also blocked while locked out - the point is
  // to slow down brute-forcing, not just reject bad guesses individually.
  const evenCorrect = await get(['admin', 'super-secret-admin-pw']);
  assert.equal(evenCorrect, 429);
});
