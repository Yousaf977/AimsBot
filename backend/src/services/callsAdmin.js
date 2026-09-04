const { db } = require('../db');
const whatsapp = require('./whatsapp');
const { logMessage } = require('../conversation/state');
const { assertContactBelongsToOffice, officeScopeClause } = require('./conversationsAdmin');

const DEFAULT_PERMISSION_MESSAGE =
  'AIMS Technologies HR would like permission to call you regarding your job application. Reply to grant or decline.';
const DAY_MS = 86_400_000;
const MAX_REQUESTS_PER_7D = 2;

function getCallPermissionStatus(contactId, office) {
  assertContactBelongsToOffice(contactId, office);
  const row = db.prepare('SELECT * FROM call_permissions WHERE office = ? AND contact_id = ?').get(office, contactId);
  if (!row) return { status: 'none', isPermanent: false, expiresAt: null };
  if (row.status === 'granted' && !row.is_permanent && row.expires_at && row.expires_at < Date.now()) {
    return { status: 'expired', isPermanent: false, expiresAt: row.expires_at };
  }
  return { status: row.status, isPermanent: !!row.is_permanent, expiresAt: row.expires_at };
}

// Enforces Meta's documented per-business-user-pair limits (max 1 request
// per 24h, max 2 requests per 7 days) locally before ever hitting the Graph
// API - Meta still enforces its own limit server-side regardless, but this
// gives HR an immediate, clear reason instead of a raw Graph API error.
async function requestCallPermission(contactId, office, { bodyText } = {}) {
  assertContactBelongsToOffice(contactId, office);
  const now = Date.now();
  const existing = db
    .prepare('SELECT request_log FROM call_permissions WHERE office = ? AND contact_id = ?')
    .get(office, contactId);
  const log = existing ? JSON.parse(existing.request_log || '[]').filter((t) => now - t < 7 * DAY_MS) : [];

  if (log.some((t) => now - t < DAY_MS)) {
    throw new Error('A permission request was already sent to this contact in the last 24 hours.');
  }
  if (log.length >= MAX_REQUESTS_PER_7D) {
    throw new Error('This contact has reached the maximum of 2 permission requests in 7 days.');
  }

  await whatsapp.sendCallPermissionRequest(office, contactId, bodyText || DEFAULT_PERMISSION_MESSAGE);
  log.push(now);
  db.prepare(
    `INSERT INTO call_permissions (office, contact_id, status, request_log, updated_at)
     VALUES (?, ?, 'pending', ?, ?)
     ON CONFLICT(office, contact_id) DO UPDATE SET status = 'pending', request_log = excluded.request_log, updated_at = excluded.updated_at`
  ).run(office, contactId, JSON.stringify(log), now);
  logMessage({ office, phone: contactId, direction: 'out', message: '[Call permission requested]' });
}

// Called from routes/webhook.js when an inbound message's
// interactive.type === 'call_permission_reply' arrives - never routed
// through flowEngine, since it's not a chat message the bot should reply to.
function recordPermissionReply(office, contactId, reply) {
  const now = Date.now();
  const status = reply.response === 'accept' ? 'granted' : 'rejected';
  const expiresAt = reply.expiration_timestamp ? Number(reply.expiration_timestamp) * 1000 : null;

  db.prepare(
    `INSERT INTO call_permissions (office, contact_id, status, is_permanent, expires_at, request_log, updated_at)
     VALUES (?, ?, ?, ?, ?, '[]', ?)
     ON CONFLICT(office, contact_id) DO UPDATE SET status = excluded.status, is_permanent = excluded.is_permanent,
       expires_at = excluded.expires_at, updated_at = excluded.updated_at`
  ).run(office, contactId, status, reply.is_permanent ? 1 : 0, expiresAt, now);

  logMessage({ office, phone: contactId, direction: 'in', message: `[Call permission ${status}]` });

  const callSignaling = require('./callSignaling'); // lazy: avoids a require cycle
  callSignaling.broadcastToOffice(office, {
    type: 'call_permission_updated',
    contactId,
    status,
    isPermanent: !!reply.is_permanent,
    expiresAt,
  });
}

async function initiateOutboundCall(contactId, office, { sdp, username } = {}) {
  assertContactBelongsToOffice(contactId, office);
  const perm = getCallPermissionStatus(contactId, office);
  if (perm.status !== 'granted') {
    throw new Error('Call permission has not been granted by this contact.');
  }

  const result = await whatsapp.initiateCall(office, contactId, { sdp });
  const waCallId = result.calls?.[0]?.id || null;
  const now = Date.now();
  db.prepare(
    `INSERT INTO calls (wa_call_id, office, contact_id, direction, status, initiated_by_username, started_at, created_at)
     VALUES (?, ?, ?, 'outbound', 'ringing', ?, ?, ?)`
  ).run(waCallId, office, contactId, username || null, now, now);
  logMessage({ office, phone: contactId, direction: 'out', message: '[Outgoing call started]' });
  return { waCallId };
}

function requireCallInOffice(waCallId, office) {
  const call = db.prepare('SELECT * FROM calls WHERE wa_call_id = ? AND office = ?').get(waCallId, office);
  if (!call) throw new Error('Unknown call.');
  return call;
}

async function acceptInboundCall(waCallId, office, sdpAnswer) {
  requireCallInOffice(waCallId, office);
  await whatsapp.preAcceptCall(office, waCallId, sdpAnswer);
  const res = await whatsapp.acceptCall(office, waCallId, sdpAnswer);
  db.prepare("UPDATE calls SET status = 'active', connected_at = ? WHERE wa_call_id = ?").run(Date.now(), waCallId);
  return res;
}

async function rejectInboundCall(waCallId, office) {
  requireCallInOffice(waCallId, office);
  await whatsapp.rejectCall(office, waCallId);
  db.prepare("UPDATE calls SET status = 'rejected', ended_at = ?, end_reason = 'rejected' WHERE wa_call_id = ?").run(
    Date.now(),
    waCallId
  );
}

async function hangupCall(waCallId, office, reason = 'hangup_hr') {
  const call = requireCallInOffice(waCallId, office);
  await whatsapp.terminateCall(office, waCallId);
  // 'hangup', not 'ended' - distinguishes "HR ended a call they were
  // actually on" from the webhook-driven statuses below, per explicit
  // instruction (a call HR hung up is not the same as one they missed).
  db.prepare("UPDATE calls SET status = 'hangup', ended_at = ?, end_reason = ? WHERE wa_call_id = ?").run(
    Date.now(),
    reason,
    waCallId
  );
  logMessage({ office: call.office, phone: call.contact_id, direction: 'out', message: '[Call ended]' });
}

// Called from routes/webhook.js for a `calls`-field webhook change. `office`
// is the full office row (has .city), `call` is one entry of `value.calls`.
function handleIncomingCallEvent({ office, call }) {
  const { normalizePakistaniPhone } = require('../utils/phone');
  const callSignaling = require('./callSignaling');
  const now = Date.now();

  if (call.event === 'connect' && call.direction === 'USER_INITIATED') {
    const contactId = normalizePakistaniPhone(call.from);
    db.prepare(
      `INSERT INTO calls (wa_call_id, office, contact_id, direction, status, started_at, created_at)
       VALUES (?, ?, ?, 'inbound', 'ringing', ?, ?)`
    ).run(call.id, office.city, contactId, now, now);
    // HR-only per explicit instruction - a real inbound call must ring at
    // this specific office's HR desk, never at the root admin's (see
    // callSignaling.broadcastIncomingCallToHR for why this is a different
    // function from the call_answered/call_ended broadcasts below, which
    // stay visible to admin/restricted_admin too).
    callSignaling.broadcastIncomingCallToHR(office.city, {
      type: 'incoming_call',
      waCallId: call.id,
      office: office.city,
      contactId,
      sdpOffer: call.session?.sdp,
    });
    return;
  }

  const existing = db.prepare('SELECT * FROM calls WHERE wa_call_id = ?').get(call.id);
  if (!existing) {
    console.warn('[calls webhook] event for unknown call id, ignoring:', call);
    return;
  }

  // Already finished via an explicit HR action (hangupCall/rejectInboundCall
  // set ended_at directly, immediately, independent of any webhook) - a
  // webhook event for the same call arriving after that must not overwrite
  // it. Without this guard, a 'terminate' event that happens to land right
  // after HR's own hangup - but before this row's connected_at write is
  // visible to it - could relabel a real "HR hung up" call as 'missed'.
  if (existing.ended_at) return;

  // Business-initiated call answered by the candidate - their SDP answer
  // arrives here. Exact event-name for this was NOT confirmed from docs;
  // treat any event carrying an "answer" session as this case.
  if (call.session?.sdp_type === 'answer') {
    db.prepare("UPDATE calls SET status = 'active', connected_at = ? WHERE wa_call_id = ?").run(now, call.id);
    callSignaling.broadcastToOffice(office.city, { type: 'call_answered', waCallId: call.id, sdp: call.session.sdp });
    return;
  }

  const endedEvents = ['terminate', 'terminated', 'reject', 'rejected', 'timeout'];
  if (endedEvents.includes(call.event)) {
    // An inbound call (candidate called HR) that ends via the WEBHOOK (the
    // caller hanging up, or Meta timing it out) while connected_at is still
    // null was never actually answered here - HR's own Answer/Decline
    // buttons go through acceptInboundCall/rejectInboundCall directly (see
    // above), which already set status/connected_at themselves before any
    // such webhook event could even arrive, so reaching this branch with no
    // connected_at means HR genuinely never engaged with it. Label it
    // 'missed' (not 'ended'/'rejected') per explicit instruction, so HR can
    // spot it in the Call Log and call the candidate back.
    let status = call.event.startsWith('reject') ? 'rejected' : 'ended';
    if (existing.direction === 'inbound' && !existing.connected_at) {
      status = 'missed';
    }
    db.prepare('UPDATE calls SET status = ?, ended_at = ?, end_reason = ? WHERE wa_call_id = ?').run(
      status,
      now,
      call.event,
      call.id
    );
    callSignaling.broadcastToOffice(office.city, { type: 'call_ended', waCallId: call.id, status });
  } else {
    console.warn('[calls webhook] unrecognized call event, please inspect and extend handleIncomingCallEvent:', call);
  }
}

function listCalls(office, { contactId } = {}) {
  const clauses = ['office = ?'];
  const params = [office];
  if (contactId) {
    clauses.push('contact_id = ?');
    params.push(contactId);
  }
  return db.prepare(`SELECT * FROM calls WHERE ${clauses.join(' AND ')} ORDER BY started_at DESC LIMIT 100`).all(...params);
}

function rowToCallLogEntry(r) {
  let name = null;
  try {
    name = JSON.parse(r.contact_data || '{}').name || null;
  } catch {
    /* ignore malformed data blob */
  }
  return {
    id: r.id,
    waCallId: r.wa_call_id,
    office: r.office,
    contactId: r.contact_id,
    name,
    direction: r.direction,
    status: r.status,
    initiatedByUsername: r.initiated_by_username,
    startedAt: r.started_at,
    connectedAt: r.connected_at,
    endedAt: r.ended_at,
    endReason: r.end_reason,
  };
}

// The standalone "Call Log" tab - every call across every office the caller
// can see, unlike listCalls above (single office, optionally one contact -
// used for the per-contact call history shown inside a Conversations
// thread). Calls are always WhatsApp (Meta's Calling API has no
// Instagram/Messenger equivalent), so `office` is always a real, populated
// column here - no completed_city workaround needed the way Social Media
// Chats requires. `officeScope` is a single city string (HR/restricted_admin
// narrowed to one), an array of permitted cities (restricted_admin,
// unnarrowed), or null (true root admin - sees every office).
function listAllCalls({ officeScope, createdAfter } = {}) {
  const { clause: scopeClause, params: scopeParams } = officeScopeClause(officeScope, 'c.office');
  const clauses = [scopeClause];
  const params = [...scopeParams];
  if (createdAfter) {
    clauses.push('c.created_at >= ?');
    params.push(createdAfter);
  }
  const rows = db
    .prepare(
      `SELECT c.*, conv.data AS contact_data
       FROM calls c
       LEFT JOIN conversations conv ON conv.contact_id = c.contact_id
       WHERE ${clauses.join(' AND ')}
       ORDER BY c.started_at DESC
       LIMIT 300`
    )
    .all(...params);
  return rows.map(rowToCallLogEntry);
}

module.exports = {
  getCallPermissionStatus,
  requestCallPermission,
  recordPermissionReply,
  initiateOutboundCall,
  acceptInboundCall,
  rejectInboundCall,
  hangupCall,
  handleIncomingCallEvent,
  listCalls,
  listAllCalls,
};
