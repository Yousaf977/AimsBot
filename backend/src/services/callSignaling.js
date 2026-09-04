const crypto = require('crypto');
const { WebSocketServer } = require('ws');

// Real-time signaling for WhatsApp voice calls (see services/callsAdmin.js
// for the actual call/permission logic this just relays). The dashboard's
// existing 1500ms polling is far too slow for something that must be
// answered within Meta's ~30-60 second window, so this is the one place in
// the project using a WebSocket instead.
//
// Auth model: a browser WebSocket handshake can't carry our normal
// `Authorization: Basic` header (the same problem mediaStore.js/routes/
// media.js solved for <img> tags), so a short-lived, single-use, in-memory
// token stands in for it - minted by an authenticated REST call
// (POST /admin/ws-token, see routes/admin.js) and consumed here on connect.
// An office (HR) token's `office` is locked permanently at mint time from
// req.adminOffice and is NEVER re-read from anything the client sends after
// that; only the shared admin account gets office: null ("sees every
// office's broadcasts"), mirroring how resolveOfficeFor treats admin vs HR
// everywhere else in this codebase.

const TOKEN_TTL_MS = 20_000; // just long enough to mint -> immediately open the WS
const tokens = new Map(); // token -> { role, office, offices, canReply, username, expiresAt }
const clients = new Set(); // { ws, role, office, offices, canReply, username }

const wss = new WebSocketServer({ noServer: true });

// `offices`/`canReply` are only meaningful for a restricted_admin token -
// null/true respectively for the root admin and HR (office) tokens, which
// were never restricted this way.
function mintWsToken({ role, office, offices = null, canReply = true, username }) {
  const token = crypto.randomBytes(24).toString('hex');
  tokens.set(token, { role, office, offices, canReply, username, expiresAt: Date.now() + TOKEN_TTL_MS });
  return token;
}

function validateAndConsumeWsToken(token) {
  const entry = tokens.get(token);
  tokens.delete(token); // single-use regardless of outcome
  if (!entry || entry.expiresAt < Date.now()) return null;
  return entry;
}

// office === null means "admin, receives every office's incoming calls";
// a restricted_admin client has office: null too but a populated `offices`
// list, so it only receives broadcasts for offices it's actually permitted.
// Used for call_answered/call_ended/call_permission_updated - follow-up
// events for a call that may have been placed/is being watched by an admin
// or restricted_admin too (see initiateOutboundCall - both roles can place
// outbound calls on any office they can access), so those stay broadcast to
// everyone watching this office. See broadcastIncomingCallToHR below for the
// one event this deliberately does NOT cover.
function broadcastToOffice(office, message) {
  const payload = JSON.stringify(message);
  for (const client of clients) {
    const matches = client.offices ? client.offices.includes(office) : client.office === null || client.office === office;
    if (matches && client.ws.readyState === client.ws.OPEN) client.ws.send(payload);
  }
}

// The initial "incoming_call" ring itself - deliberately narrower than
// broadcastToOffice above: goes ONLY to that specific office's own HR
// (role === 'office') account, never to the root admin or any
// restricted_admin, even one with access to this office. Per explicit
// instruction - a real inbound candidate call must ring at the one specific
// office's desk, not at admin's, so it's answered by the right people
// without ambiguity about whose job it is to pick up.
function broadcastIncomingCallToHR(office, message) {
  const payload = JSON.stringify(message);
  let delivered = 0;
  for (const client of clients) {
    if (client.role === 'office' && client.office === office && client.ws.readyState === client.ws.OPEN) {
      client.ws.send(payload);
      delivered += 1;
    }
  }
  // A ring that reaches nobody is otherwise a completely silent failure -
  // this is the one signal that tells us whether the problem is "no HR
  // dashboard was actually connected for this office" (this warning fires)
  // versus "it was sent but the browser/OS didn't show it" (this doesn't).
  if (delivered === 0) {
    console.warn(
      `[callSignaling] incoming_call for ${office} (waCallId=${message.waCallId}) delivered to 0 connected HR clients - ` +
        `either no one is logged into that office's dashboard right now, or their WebSocket connection was dead at the time.`
    );
  }
}

async function handleClientMessage(client, raw) {
  const callsAdmin = require('./callsAdmin'); // lazy: avoids a require cycle with callsAdmin.js
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }

  // For an office (HR) connection, client.office is always used - msg.office
  // is only ever consulted for an admin/restricted_admin connection, which
  // isn't locked to one office and must say which one it's acting on for
  // this message. A restricted_admin's choice is further checked against
  // its permitted office list - never just trusted from the message.
  // Temporary diagnostic: the client reports exactly what happened on its
  // end at the moment an incoming_call ring arrived (see CallManager.jsx) -
  // logged here so it's visible in the server logs even when the browser
  // tab was minimized/backgrounded with nobody watching DevTools live.
  if (msg.type === 'client_debug') {
    console.log(`[client_debug] ${client.username || client.role} (office=${client.office}):`, msg);
    return;
  }

  const office = client.office || msg.office;
  if (!office) {
    client.ws.send(JSON.stringify({ type: 'call_error', waCallId: msg.waCallId, error: 'office is required.' }));
    return;
  }
  if (client.offices && !client.offices.includes(office)) {
    client.ws.send(JSON.stringify({ type: 'call_error', waCallId: msg.waCallId, error: 'You do not have access to this office.' }));
    return;
  }

  const CALL_ACTIONS = ['call_offer', 'call_accept', 'call_reject', 'hangup'];
  if (CALL_ACTIONS.includes(msg.type) && client.canReply === false) {
    client.ws.send(JSON.stringify({ type: 'call_error', waCallId: msg.waCallId, error: 'This account has view-only access to conversations.' }));
    return;
  }

  try {
    if (msg.type === 'call_offer') {
      const { waCallId } = await callsAdmin.initiateOutboundCall(msg.contactId, office, {
        sdp: msg.sdp,
        username: client.username,
      });
      client.ws.send(JSON.stringify({ type: 'call_initiated', waCallId, contactId: msg.contactId }));
    } else if (msg.type === 'call_accept') {
      await callsAdmin.acceptInboundCall(msg.waCallId, office, msg.sdp);
      client.ws.send(JSON.stringify({ type: 'call_accepted_ack', waCallId: msg.waCallId }));
    } else if (msg.type === 'call_reject') {
      await callsAdmin.rejectInboundCall(msg.waCallId, office);
    } else if (msg.type === 'hangup') {
      await callsAdmin.hangupCall(msg.waCallId, office);
    }
  } catch (err) {
    client.ws.send(JSON.stringify({ type: 'call_error', waCallId: msg.waCallId, error: err.message }));
  }
}

function handleUpgrade(req, socket, head) {
  const url = new URL(req.url, 'http://internal');
  if (url.pathname !== '/ws/calls') {
    socket.destroy();
    return;
  }
  const auth = validateAndConsumeWsToken(url.searchParams.get('token'));
  if (!auth) {
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    const client = { ws, ...auth, isAlive: true };
    clients.add(client);
    ws.on('message', (raw) => handleClientMessage(client, raw));
    ws.on('pong', () => {
      client.isAlive = true;
    });
    ws.on('close', () => clients.delete(client));
  });
}

// A WebSocket can go silently dead (readyState still reports OPEN, no close
// event ever fires) when an idle connection is dropped by something in the
// middle - a proxy, NAT, or the ngrok tunnel used for local testing - without
// sending a proper close frame either direction. Without this, a stale
// client just sits in `clients` forever: broadcastIncomingCallToHR "sends"
// the ring to it, the call succeeds at the JS level, and nothing ever
// reaches the browser - which is exactly how a real inbound call can vanish
// with no ring and no error on either side. Standard `ws` library pattern:
// ping everyone every 25s; anyone who didn't pong back since the last round
// is terminated (forcing a real close -> the client's onclose reconnect
// logic in callClient.js kicks in) rather than trusted to still be there.
// The recurring traffic itself also helps prevent idle-timeout policies
// (nginx's default proxy_read_timeout, ngrok, etc.) from ever triggering.
const HEARTBEAT_INTERVAL_MS = 25_000;

// Extracted so tests can trigger a sweep directly instead of waiting 25 real
// seconds for the interval below to fire.
function runHeartbeatSweep() {
  for (const client of clients) {
    if (client.isAlive === false) {
      client.ws.terminate();
      clients.delete(client);
      continue;
    }
    client.isAlive = false;
    client.ws.ping();
  }
}

const heartbeatTimer = setInterval(runHeartbeatSweep, HEARTBEAT_INTERVAL_MS);
// Never keep the process alive just for this - matters for the test suite
// (each test file's process should exit as soon as its tests finish) and is
// simply correct practice for a recurring background timer either way.
heartbeatTimer.unref();

module.exports = {
  mintWsToken,
  validateAndConsumeWsToken,
  broadcastToOffice,
  broadcastIncomingCallToHR,
  handleUpgrade,
  runHeartbeatSweep,
};
