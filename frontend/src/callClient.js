import { apiFetch, getSession } from './api.js';

// Module-singleton WebSocket client for WhatsApp voice calling (see
// backend/src/services/callSignaling.js). Mirrors api.js's plain-module,
// no-Context/no-Redux style - there's only ever one active WS connection
// per logged-in session.

let ws = null;
let reconnectTimer = null;
const listeners = new Set();
let callStarter = null; // registered by CallManager; ConversationsInbox calls through this

async function connect() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  if (!getSession()) return;

  let token;
  try {
    ({ token } = await apiFetch('/admin/ws-token', { method: 'POST' }));
  } catch {
    scheduleReconnect();
    return;
  }

  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws/calls?token=${token}`);
  ws.onmessage = (evt) => {
    let msg;
    try {
      msg = JSON.parse(evt.data);
    } catch {
      return;
    }
    listeners.forEach((fn) => fn(msg));
  };
  ws.onclose = () => {
    ws = null;
    scheduleReconnect();
  };
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (getSession()) connect();
  }, 2000);
}

function disconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  // Deliberately does NOT clear `listeners` - components own their own
  // subscription lifecycle via the unsubscribe function subscribe() already
  // returns. Wiping every listener here previously meant that if this ran
  // for any reason other than a real logout (e.g. a stray re-run of the
  // effect that calls connect/disconnect), a component's live permission-
  // update listener could silently vanish until it happened to resubscribe -
  // which looked exactly like "the dashboard doesn't update in real time".
  ws?.close();
  ws = null;
}

function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// Returns whether the message actually went out - callers that show an
// optimistic UI state (e.g. a "Calling…" banner) MUST check this, since a
// silently-dropped send here (the WS reconnecting, or never having
// connected yet) previously left that banner up forever with no feedback
// that nothing was ever sent to the server at all.
function send(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
    return true;
  }
  return false;
}

function isConnected() {
  return !!ws && ws.readyState === WebSocket.OPEN;
}

function registerCallStarter(fn) {
  callStarter = fn;
}

function startCall(contactId, office, contactName) {
  callStarter?.(contactId, office, contactName);
}

export { connect, disconnect, subscribe, send, isConnected, registerCallStarter, startCall };
