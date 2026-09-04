const { db } = require('../db');

const GRAPH_VERSION = process.env.META_GRAPH_API_VERSION || 'v18.0';
const GRAPH_BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;

function getOfficeByCity(city) {
  return db.prepare('SELECT * FROM offices WHERE city = ?').get(city);
}

function getAllOffices() {
  return db.prepare('SELECT * FROM offices').all();
}

// Meta does not include which office a message belongs to except via the
// `phone_number_id` in the webhook metadata - this is how we route an
// inbound message (and its Sheet tab / office context) to the right office,
// per spec Section 3.
function getOfficeByPhoneNumberId(phoneNumberId) {
  return db
    .prepare('SELECT * FROM offices WHERE phone_number_id = ?')
    .get(phoneNumberId);
}

function upsertOfficeCredentials(city, { phone_number_id, access_token }) {
  db.prepare(
    `UPDATE offices SET phone_number_id = ?, access_token = ?, verified = 0 WHERE city = ?`
  ).run(phone_number_id, access_token, city);
}

// CVs are filed under whichever office matches the candidate's SELECTED
// LIVING CITY (see flowEngine.finalizeApplication), not necessarily the
// office number they messaged - each office can have its own Drive folder.
function setOfficeDriveFolder(city, driveFolderId) {
  db.prepare('UPDATE offices SET drive_folder_id = ? WHERE city = ?').run(driveFolderId, city);
}

function setOfficeWabaId(city, wabaId) {
  db.prepare('UPDATE offices SET waba_id = ? WHERE city = ?').run(wabaId, city);
}

// On/off switch for this office's bot (see routes/webhook.js
// handleWhatsAppPayload) - a pure DB flag, no live Meta call involved, so
// toggling is instant and never fails from a bad/expired token the way
// enable-calling/disable-calling can.
function setOfficeBotEnabled(city, enabled) {
  db.prepare('UPDATE offices SET bot_enabled = ? WHERE city = ?').run(enabled ? 1 : 0, city);
}

// One-time-per-WABA production setup step (Meta's own docs call this
// "Subscribe Your App to the WABA"): without it, a WhatsApp Business
// Account defaults to routing real messages to Meta's own internal test
// app instead of ours, so our webhook never receives them even though the
// Configuration page shows our URL as correctly set up. Safe to call again
// later (e.g. after regenerating a token) - it's idempotent.
async function subscribeAppToWaba(city) {
  const office = getOfficeByCity(city);
  if (!office || !office.waba_id || !office.access_token) {
    return { ok: false, error: 'Missing WhatsApp Business Account ID or access token for this office.' };
  }

  try {
    const res = await fetch(`${GRAPH_BASE}/${office.waba_id}/subscribed_apps`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${office.access_token}` },
    });
    const json = await res.json();
    if (!res.ok) {
      return { ok: false, error: json?.error?.message || `Graph API error (HTTP ${res.status})` };
    }
    return { ok: true, raw: json };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// Lets the Admin Panel show which apps are currently subscribed to this
// WABA, so it's obvious whether "Aims Chatbot" (or whatever this app is
// named) is in the list, without needing a separate Graph API Explorer call.
async function getWabaSubscribedApps(city) {
  const office = getOfficeByCity(city);
  if (!office || !office.waba_id || !office.access_token) {
    return { ok: false, error: 'Missing WhatsApp Business Account ID or access token for this office.' };
  }

  try {
    const res = await fetch(`${GRAPH_BASE}/${office.waba_id}/subscribed_apps`, {
      headers: { Authorization: `Bearer ${office.access_token}` },
    });
    const json = await res.json();
    if (!res.ok) {
      return { ok: false, error: json?.error?.message || `Graph API error (HTTP ${res.status})` };
    }
    const apps = (json.data || []).map((d) => d.whatsapp_business_api_data?.name).filter(Boolean);
    return { ok: true, apps };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// GET /v18.0/{phone-number-id} - confirms the phone_number_id + access_token
// pair is valid and returns the verified_name, used for the Admin Panel's
// green "Verified" badge and Test Connection button.
async function verifyOfficeConnection(city) {
  const office = getOfficeByCity(city);
  if (!office || !office.phone_number_id || !office.access_token) {
    return { ok: false, error: 'Missing phone_number_id or access_token for this office.' };
  }

  try {
    const res = await fetch(`${GRAPH_BASE}/${office.phone_number_id}`, {
      headers: { Authorization: `Bearer ${office.access_token}` },
    });
    const json = await res.json();

    if (!res.ok) {
      return { ok: false, error: json?.error?.message || `Graph API error (HTTP ${res.status})` };
    }

    const displayName = json.verified_name || json.display_phone_number || office.city;
    db.prepare(
      `UPDATE offices SET display_name = ?, verified = 1, last_verified_at = ? WHERE city = ?`
    ).run(displayName, Date.now(), city);

    return { ok: true, displayName, raw: json };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function postMessage(city, payload) {
  const office = getOfficeByCity(city);
  if (!office || !office.phone_number_id || !office.access_token) {
    throw new Error(`Office "${city}" has no configured WhatsApp credentials.`);
  }

  const res = await fetch(`${GRAPH_BASE}/${office.phone_number_id}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${office.access_token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ messaging_product: 'whatsapp', ...payload }),
  });

  const json = await res.json();
  if (!res.ok) {
    throw new Error(json?.error?.message || `Failed to send message (HTTP ${res.status})`);
  }
  return json;
}

async function sendText(city, to, body) {
  return postMessage(city, { to, type: 'text', text: { body } });
}

// Reply buttons: up to 3 tappable options. Each button's `id` is what comes
// back in the webhook's interactive.button_reply.id when tapped - the
// caller is responsible for choosing ids the message handler understands.
// Per WhatsApp API limits: max 3 buttons, each title max 20 characters.
async function sendInteractiveButtons(city, to, { body, buttons }) {
  return postMessage(city, {
    to,
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: body },
      action: {
        buttons: buttons.slice(0, 3).map((b) => ({
          type: 'reply',
          reply: { id: b.id, title: String(b.title).slice(0, 20) },
        })),
      },
    },
  });
}

// List message: for 4+ options where reply buttons (max 3) don't fit.
// `sections` is [{ title?, rows: [{ id, title, description? }] }] - max 10
// rows total across all sections; each row title max 24 characters.
async function sendInteractiveList(city, to, { body, buttonLabel, sections }) {
  return postMessage(city, {
    to,
    type: 'interactive',
    interactive: {
      type: 'list',
      body: { text: body },
      action: {
        button: String(buttonLabel).slice(0, 20),
        sections: sections.map((s) => ({
          ...(s.title ? { title: s.title } : {}),
          rows: s.rows.map((r) => ({
            id: r.id,
            title: String(r.title).slice(0, 24),
            ...(r.description ? { description: String(r.description).slice(0, 72) } : {}),
          })),
        })),
      },
    },
  });
}

// Meta's two-step media download flow: resolve the media ID to a temporary
// signed URL, then fetch the binary with the same access token.
async function downloadMedia(city, mediaId) {
  const office = getOfficeByCity(city);
  if (!office || !office.access_token) {
    throw new Error(`Office "${city}" has no configured access token.`);
  }

  const metaRes = await fetch(`${GRAPH_BASE}/${mediaId}`, {
    headers: { Authorization: `Bearer ${office.access_token}` },
  });
  const meta = await metaRes.json();
  if (!metaRes.ok) {
    throw new Error(meta?.error?.message || `Failed to resolve media (HTTP ${metaRes.status})`);
  }

  const fileRes = await fetch(meta.url, {
    headers: { Authorization: `Bearer ${office.access_token}` },
  });
  if (!fileRes.ok) {
    throw new Error(`Failed to download media binary (HTTP ${fileRes.status})`);
  }

  const arrayBuffer = await fileRes.arrayBuffer();
  return {
    buffer: Buffer.from(arrayBuffer),
    mimeType: meta.mime_type || fileRes.headers.get('content-type') || 'application/octet-stream',
    sha256: meta.sha256,
    fileSize: meta.file_size,
  };
}

// Uploads a file to Meta's media store for this office's number, returning a
// media ID good for one outbound send - required before sending any
// image/document via sendMediaMessage below (WhatsApp doesn't accept raw
// bytes or arbitrary URLs directly in the message payload for this).
async function uploadMedia(city, { buffer, mimeType, filename }) {
  const office = getOfficeByCity(city);
  if (!office || !office.phone_number_id || !office.access_token) {
    throw new Error(`Office "${city}" has no configured WhatsApp credentials.`);
  }

  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('file', new Blob([buffer], { type: mimeType }), filename || 'upload');

  const res = await fetch(`${GRAPH_BASE}/${office.phone_number_id}/media`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${office.access_token}` },
    body: form,
  });
  const json = await res.json();
  if (!res.ok) {
    throw new Error(json?.error?.message || `Failed to upload media (HTTP ${res.status})`);
  }
  return json.id;
}

// Sends an already-uploaded media ID as an image, audio, or document message
// - `type` must be 'image'/'audio'/'document' (anything else falls back to
// 'document' so a candidate can always at least download the file, even for
// formats WhatsApp won't render inline). Note: WhatsApp only accepts audio in
// specific formats (AAC, MP4, MP3, AMR, or OGG/Opus) - a browser-recorded
// voice note that isn't one of these will be rejected by Meta's API with a
// clear error, surfaced through the same postMessage error path as any other
// send failure.
async function sendMediaMessage(city, to, { mediaId, type, filename }) {
  const kind = type === 'image' || type === 'audio' ? type : 'document';
  const payload = { [kind]: { id: mediaId, ...(kind === 'document' && filename ? { filename } : {}) } };
  return postMessage(city, { to, type: kind, ...payload });
}

// WhatsApp Business Calling (see services/callsAdmin.js for the office-scoped
// business logic built on top of these). Mirrors postMessage's shape but
// hits /calls instead of /messages - kept unexported, like postMessage.
async function postCall(city, payload) {
  const office = getOfficeByCity(city);
  if (!office || !office.phone_number_id || !office.access_token) {
    throw new Error(`Office "${city}" has no configured WhatsApp credentials.`);
  }

  const res = await fetch(`${GRAPH_BASE}/${office.phone_number_id}/calls`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${office.access_token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ messaging_product: 'whatsapp', ...payload }),
  });

  const json = await res.json();
  if (!res.ok) {
    throw new Error(json?.error?.message || `Failed to send call action (HTTP ${res.status})`);
  }
  return json;
}

// Mandatory before any business-initiated call - WhatsApp requires explicit
// user consent to be called, separate from messaging consent. Sent through
// the ordinary /messages endpoint (not /calls) as an interactive message, so
// this reuses postMessage rather than postCall.
async function sendCallPermissionRequest(city, to, bodyText) {
  return postMessage(city, {
    to,
    type: 'interactive',
    interactive: {
      type: 'call_permission_request',
      action: { name: 'call_permission_request' },
      body: { text: bodyText },
    },
  });
}

// Business-initiated call: `sdp` is a complete (non-trickle - all ICE
// candidates already gathered) WebRTC offer generated in the HR browser.
// Response shape: { messaging_product, calls: [{ id: 'wacid...' }] }.
async function initiateCall(city, to, { sdp } = {}) {
  return postCall(city, { to, action: 'connect', session: { sdp_type: 'offer', sdp } });
}

// Inbound (user-initiated) call: pre_accept sends our SDP answer early to
// speed up connection setup (Meta's own recommendation to avoid audio
// clipping); accept finalizes it - per Meta's docs, media should only be
// expected to flow after the 200 OK on accept.
async function preAcceptCall(city, callId, sdpAnswer) {
  return postCall(city, { call_id: callId, action: 'pre_accept', session: { sdp_type: 'answer', sdp: sdpAnswer } });
}
async function acceptCall(city, callId, sdpAnswer) {
  return postCall(city, { call_id: callId, action: 'accept', session: { sdp_type: 'answer', sdp: sdpAnswer } });
}
async function rejectCall(city, callId) {
  return postCall(city, { call_id: callId, action: 'reject' });
}
async function terminateCall(city, callId) {
  return postCall(city, { call_id: callId, action: 'terminate' });
}

// GET /{phone_number_id}/settings - confirms whether Calling is enabled for
// this number and refreshes the local offices.calling_status cache, same
// pattern as verifyOfficeConnection refreshing `verified`.
async function getCallingSettings(city) {
  const office = getOfficeByCity(city);
  if (!office || !office.phone_number_id || !office.access_token) {
    return { ok: false, error: 'Missing phone_number_id or access_token for this office.' };
  }
  try {
    const res = await fetch(`${GRAPH_BASE}/${office.phone_number_id}/settings`, {
      headers: { Authorization: `Bearer ${office.access_token}` },
    });
    const json = await res.json();
    if (!res.ok) return { ok: false, error: json?.error?.message || `Graph API error (HTTP ${res.status})` };

    const calling = json.calling || {};
    db.prepare('UPDATE offices SET calling_status = ?, calling_checked_at = ? WHERE city = ?').run(
      calling.status || 'NOT_SET',
      Date.now(),
      city
    );
    return {
      ok: true,
      status: calling.status || 'NOT_SET',
      callIconVisibility: calling.call_icon_visibility,
      callbackPermissionStatus: calling.callback_permission_status,
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// POST /{phone_number_id}/settings - turns calling on/off for this number.
// call_icon_visibility DEFAULT shows the call icon to candidates (also lets
// them call HR unsolicited); callback_permission_status ENABLED means a
// candidate who calls in gets prompted afterward to grant future callback
// permission automatically (see Meta's docs on call permissions).
async function setCallingStatus(city, status) {
  const office = getOfficeByCity(city);
  if (!office || !office.phone_number_id || !office.access_token) {
    return { ok: false, error: 'Missing phone_number_id or access_token for this office.' };
  }
  try {
    const res = await fetch(`${GRAPH_BASE}/${office.phone_number_id}/settings`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${office.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        calling:
          status === 'ENABLED'
            ? { status, call_icon_visibility: 'DEFAULT', callback_permission_status: 'ENABLED' }
            : { status },
      }),
    });
    const json = await res.json();
    if (!res.ok) return { ok: false, error: json?.error?.message || `Graph API error (HTTP ${res.status})` };
    return getCallingSettings(city); // refresh + return the confirmed state
  } catch (err) {
    return { ok: false, error: err.message };
  }
}
const enableCalling = (city) => setCallingStatus(city, 'ENABLED');
const disableCalling = (city) => setCallingStatus(city, 'DISABLED');

module.exports = {
  getOfficeByCity,
  getAllOffices,
  getOfficeByPhoneNumberId,
  upsertOfficeCredentials,
  setOfficeDriveFolder,
  setOfficeWabaId,
  setOfficeBotEnabled,
  subscribeAppToWaba,
  getWabaSubscribedApps,
  uploadMedia,
  sendMediaMessage,
  verifyOfficeConnection,
  sendText,
  sendInteractiveButtons,
  sendInteractiveList,
  downloadMedia,
  sendCallPermissionRequest,
  initiateCall,
  preAcceptCall,
  acceptCall,
  rejectCall,
  terminateCall,
  getCallingSettings,
  enableCalling,
  disableCalling,
  GRAPH_BASE,
};
