// services/callSignaling.js: the WS token mint/consume lifecycle, and
// office-isolation of broadcasts - using REAL WebSocket connections (the
// `ws` package works as a client in Node too, no browser needed) against a
// real http.Server with the actual upgrade handler wired in, exactly like
// server.js does.

const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-callsignaling-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;

const callSignaling = require('../src/services/callSignaling');

let server;
let baseWsUrl;

test.before(async () => {
  server = http.createServer((req, res) => res.writeHead(404).end());
  server.on('upgrade', (req, socket, head) => callSignaling.handleUpgrade(req, socket, head));
  await new Promise((resolve) => server.listen(0, resolve));
  baseWsUrl = `ws://127.0.0.1:${server.address().port}/ws/calls`;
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

function openWs(token) {
  return new WebSocket(`${baseWsUrl}?token=${token}`);
}

function onceOpenOrClose(ws) {
  return new Promise((resolve) => {
    ws.once('open', () => resolve('open'));
    ws.once('close', () => resolve('close'));
    ws.once('error', () => resolve('close'));
  });
}

test('a minted token is valid exactly once - the second connection attempt with the same token is refused', async () => {
  const token = callSignaling.mintWsToken({ role: 'office', office: 'Faisalabad', username: 'faisalabad_hr' });

  const first = openWs(token);
  assert.equal(await onceOpenOrClose(first), 'open');
  first.close();

  const second = openWs(token); // reusing the same (now-consumed) token
  assert.equal(await onceOpenOrClose(second), 'close');
});

test('an unknown/garbage token is refused', async () => {
  const ws = openWs('not-a-real-token');
  assert.equal(await onceOpenOrClose(ws), 'close');
});

test('broadcastToOffice only reaches a client scoped to that office, and always reaches admin (office: null) clients', async () => {
  const fsdToken = callSignaling.mintWsToken({ role: 'office', office: 'Faisalabad', username: 'faisalabad_hr' });
  const lhrToken = callSignaling.mintWsToken({ role: 'office', office: 'Lahore', username: 'lahore_hr' });
  const adminToken = callSignaling.mintWsToken({ role: 'admin', office: null, username: null });

  const fsdWs = openWs(fsdToken);
  const lhrWs = openWs(lhrToken);
  const adminWs = openWs(adminToken);
  await Promise.all([fsdWs, lhrWs, adminWs].map((ws) => new Promise((resolve) => ws.once('open', resolve))));

  const fsdMessages = [];
  const lhrMessages = [];
  const adminMessages = [];
  fsdWs.on('message', (raw) => fsdMessages.push(JSON.parse(raw)));
  lhrWs.on('message', (raw) => lhrMessages.push(JSON.parse(raw)));
  adminWs.on('message', (raw) => adminMessages.push(JSON.parse(raw)));

  callSignaling.broadcastToOffice('Faisalabad', { type: 'incoming_call', contactId: '+923005551234' });

  // give the event loop a tick for the sends to land
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(fsdMessages.length, 1);
  assert.equal(fsdMessages[0].type, 'incoming_call');
  assert.equal(lhrMessages.length, 0); // Lahore never sees Faisalabad's call
  assert.equal(adminMessages.length, 1); // admin sees every office

  fsdWs.close();
  lhrWs.close();
  adminWs.close();
});

test('broadcastIncomingCallToHR reaches ONLY that specific office\'s HR (office role) client - never admin, never a restricted_admin, not even one permitted for that office', async () => {
  const fsdHrToken = callSignaling.mintWsToken({ role: 'office', office: 'Faisalabad', username: 'faisalabad_hr' });
  const lhrHrToken = callSignaling.mintWsToken({ role: 'office', office: 'Lahore', username: 'lahore_hr' });
  const adminToken = callSignaling.mintWsToken({ role: 'admin', office: null, username: null });
  const restrictedToken = callSignaling.mintWsToken({
    role: 'restricted_admin',
    office: null,
    offices: ['Faisalabad', 'Lahore'],
    username: 'restricted_person',
  });

  const fsdHrWs = openWs(fsdHrToken);
  const lhrHrWs = openWs(lhrHrToken);
  const adminWs = openWs(adminToken);
  const restrictedWs = openWs(restrictedToken);
  await Promise.all([fsdHrWs, lhrHrWs, adminWs, restrictedWs].map((ws) => new Promise((resolve) => ws.once('open', resolve))));

  const fsdMessages = [];
  const lhrMessages = [];
  const adminMessages = [];
  const restrictedMessages = [];
  fsdHrWs.on('message', (raw) => fsdMessages.push(JSON.parse(raw)));
  lhrHrWs.on('message', (raw) => lhrMessages.push(JSON.parse(raw)));
  adminWs.on('message', (raw) => adminMessages.push(JSON.parse(raw)));
  restrictedWs.on('message', (raw) => restrictedMessages.push(JSON.parse(raw)));

  callSignaling.broadcastIncomingCallToHR('Faisalabad', { type: 'incoming_call', contactId: '+923005551234' });
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(fsdMessages.length, 1, "Faisalabad's own HR must receive the ring");
  assert.equal(fsdMessages[0].type, 'incoming_call');
  assert.equal(lhrMessages.length, 0, "a DIFFERENT office's HR must never receive it");
  assert.equal(adminMessages.length, 0, 'admin must NEVER receive an incoming call ring - HR-only per explicit instruction');
  assert.equal(
    restrictedMessages.length,
    0,
    'a restricted_admin must never receive it either, even with Faisalabad in its permitted office list'
  );

  fsdHrWs.close();
  lhrHrWs.close();
  adminWs.close();
  restrictedWs.close();
});

test('a responsive client survives repeated heartbeat sweeps (ping -> pong round trip keeps it alive)', async () => {
  const token = callSignaling.mintWsToken({ role: 'office', office: 'Faisalabad', username: 'faisalabad_hr' });
  const ws = openWs(token);
  await new Promise((resolve) => ws.once('open', resolve));

  callSignaling.runHeartbeatSweep(); // sends a ping; the `ws` client library auto-replies with a pong
  await new Promise((resolve) => setTimeout(resolve, 100)); // real round trip time, even on localhost
  callSignaling.runHeartbeatSweep(); // client already ponged back, so this must NOT terminate it
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(ws.readyState, WebSocket.OPEN, 'a client that ponged back must survive the next sweep');
  ws.close();
});

test('a client that never pongs back gets terminated on the very next sweep, freeing it from broadcasts', async () => {
  const token = callSignaling.mintWsToken({ role: 'office', office: 'Faisalabad', username: 'faisalabad_hr' });
  const ws = openWs(token);
  await new Promise((resolve) => ws.once('open', resolve));

  const closed = new Promise((resolve) => ws.once('close', resolve));
  // Two sweeps with no gap at all - a real ping->pong round trip requires at
  // least one more event-loop/network turnaround than this, so the second
  // sweep deterministically finds isAlive still false from the first and
  // terminates, exactly like a truly dead/silently-dropped connection would.
  callSignaling.runHeartbeatSweep();
  callSignaling.runHeartbeatSweep();

  await closed;
  assert.equal(ws.readyState, WebSocket.CLOSED);
});
