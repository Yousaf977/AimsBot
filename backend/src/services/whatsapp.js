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
// Checks the office's own PRIMARY number first (unchanged - matches every
// existing office exactly as before), then falls back to a SECONDARY number
// (see db/index.js's comment on office_secondary_numbers) if the primary
// doesn't match. A match via the secondary table returns the office's real
// row (so bot_enabled/verified/etc. all still come from the actual office
// config, same shape callers already expect) with two extra, non-standard
// fields attached - _inboundPhoneNumberId/_inboundAccessToken - which ONLY
// routes/webhook.js reads, to remember which exact number this candidate
// messaged so every reply in that conversation goes back out the same way
// (see conversation/flowEngine.js's use of conversation.inbound_phone_number_id).
function getOfficeByPhoneNumberId(phoneNumberId) {
  const primary = db.prepare('SELECT * FROM offices WHERE phone_number_id = ?').get(phoneNumberId);
  if (primary) return primary;

  const secondary = db.prepare('SELECT * FROM office_secondary_numbers WHERE phone_number_id = ?').get(phoneNumberId);
  if (!secondary) return null;
  const office = db.prepare('SELECT * FROM offices WHERE city = ?').get(secondary.office);
  if (!office) return null;
  return { ...office, _inboundPhoneNumberId: secondary.phone_number_id, _inboundAccessToken: secondary.access_token };
}

// --- Secondary WhatsApp numbers (Admin Settings -> WhatsApp Numbers) -------
function listSecondaryNumbers(city) {
  return db.prepare('SELECT * FROM office_secondary_numbers WHERE office = ? ORDER BY added_at').all(city);
}

function addSecondaryNumber(city, { phoneNumberId, accessToken, label, wabaId }) {
  if (!phoneNumberId || !accessToken) throw new Error('phoneNumberId and accessToken are both required.');
  db.prepare(
    `INSERT INTO office_secondary_numbers (phone_number_id, office, access_token, label, waba_id, added_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(phone_number_id) DO UPDATE SET office = excluded.office, access_token = excluded.access_token, label = excluded.label, waba_id = COALESCE(excluded.waba_id, office_secondary_numbers.waba_id)`
  ).run(phoneNumberId, city, accessToken, label || null, wabaId || null, Date.now());
}

function removeSecondaryNumber(phoneNumberId) {
  db.prepare('DELETE FROM office_secondary_numbers WHERE phone_number_id = ?').run(phoneNumberId);
}

// Looked up fresh at SEND time (see flowEngine.js) rather than cached on the
// conversation, same reasoning as every other read-time lookup in this app -
// if the token is ever rotated, every conversation picks up the new one
// immediately rather than being stuck with a stale copy.
function getSecondaryNumber(phoneNumberId) {
  return db.prepare('SELECT * FROM office_secondary_numbers WHERE phone_number_id = ?').get(phoneNumberId);
}

function upsertOfficeCredentials(city, { phone_number_id, access_token }) {
  // "Verified" only resets when the credentials really changed.
  db.prepare(
    `UPDATE offices SET verified = CASE WHEN phone_number_id IS ? AND access_token IS ? THEN verified ELSE 0 END,
       phone_number_id = ?, access_token = ? WHERE city = ?`
  ).run(phone_number_id, access_token, phone_number_id, access_token, city);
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
async function subscribeAppToWaba(city, override) {
  const office = getOfficeByCity(city);
  const wabaId = override?.wabaId || office?.waba_id;
  const accessToken = override?.accessToken || office?.access_token;
  if (!wabaId || !accessToken) {
    return { ok: false, error: 'Missing WhatsApp Business Account ID or access token.' };
  }

  try {
    const res = await fetch(`${GRAPH_BASE}/${wabaId}/subscribed_apps`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}` },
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

// WhatsApp Embedded Signup (the "Connect your existing WhatsApp Business
// app" QR-code flow - see whatsapp-connect.html) hands back a short-lived
// `code`, not a usable access token. This is the one Graph call that turns
// it into a real token, and it must happen server-side: it needs the App
// Secret, which the public HTML page can never be trusted with. The code
// itself expires in roughly 30 seconds, so this is called immediately by
// the page itself (see routes/admin.js POST .../whatsapp-embedded-signup) -
// nothing is ever relayed through chat/a person re-typing it.
// WHATSAPP_APP_ID is not secret (it's already public in the page's own JS,
// Meta app IDs always are) - only a safety-net fallback here in case the env
// var is unset, matching the literal id whatsapp-connect.html was generated
// with.
const WHATSAPP_APP_ID = process.env.WHATSAPP_APP_ID || '1364549359077739';

async function exchangeEmbeddedSignupCode(code) {
  const appSecret = process.env.META_APP_SECRET;
  if (!appSecret) return { ok: false, error: 'META_APP_SECRET is not set in .env on the server - cannot exchange the code.' };
  if (!code) return { ok: false, error: 'No code was provided.' };

  try {
    const url = `${GRAPH_BASE}/oauth/access_token?client_id=${WHATSAPP_APP_ID}&client_secret=${appSecret}&code=${encodeURIComponent(code)}`;
    const res = await fetch(url);
    const json = await res.json();
    if (!res.ok || !json.access_token) {
      return { ok: false, error: json?.error?.message || `Graph API error (HTTP ${res.status})` };
    }
    return { ok: true, accessToken: json.access_token, expiresIn: json.expires_in || null };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// Lets the Admin Panel show which apps are currently subscribed to this
// WABA, so it's obvious whether "Aims Chatbot" (or whatever this app is
// named) is in the list, without needing a separate Graph API Explorer call.
async function getWabaSubscribedApps(city, override) {
  const office = getOfficeByCity(city);
  const wabaId = override?.wabaId || office?.waba_id;
  const accessToken = override?.accessToken || office?.access_token;
  if (!wabaId || !accessToken) {
    return { ok: false, error: 'Missing WhatsApp Business Account ID or access token.' };
  }

  try {
    const res = await fetch(`${GRAPH_BASE}/${wabaId}/subscribed_apps`, {
      headers: { Authorization: `Bearer ${accessToken}` },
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

// Meta answers 200 for ANY valid ID, e.g. the WABA ID pasted in the wrong box
// - which used to show a green "Verified". Only a real phone number has a
// display_phone_number.
const PHONE_FIELDS = 'display_phone_number,verified_name';
const NOT_A_PHONE_ID =
  'This is not a Phone Number ID (it may be the WhatsApp Business Account ID). Copy the one labelled "Phone number ID" in Meta.';

// GET /{phone-number-id} - confirms the phone_number_id + access_token
// pair is valid and returns the verified_name, used for the Admin Panel's
// green "Verified" badge and Test Connection button.
async function verifyOfficeConnection(city) {
  const office = getOfficeByCity(city);
  if (!office || !office.phone_number_id || !office.access_token) {
    return { ok: false, error: 'Missing phone_number_id or access_token for this office.' };
  }

  try {
    const res = await fetch(`${GRAPH_BASE}/${office.phone_number_id}?fields=${PHONE_FIELDS}`, {
      headers: { Authorization: `Bearer ${office.access_token}` },
    });
    const json = await res.json();

    if (!res.ok) {
      return { ok: false, error: json?.error?.message || `Graph API error (HTTP ${res.status})` };
    }

    if (!json.display_phone_number) return { ok: false, error: NOT_A_PHONE_ID };

    const displayName = json.verified_name || json.display_phone_number;
    db.prepare(
      `UPDATE offices SET display_name = ?, verified = 1, last_verified_at = ? WHERE city = ?`
    ).run(displayName, Date.now(), city);

    return { ok: true, displayName, raw: json };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// Same check as verifyOfficeConnection, but for a secondary number - there's
// no offices row to write a "verified" flag onto, so this just confirms the
// phoneNumberId/accessToken pair is actually live and returns the verified
// name for the Admin Panel to show, same as the primary "Test Connection".
async function verifySecondaryNumberConnection(phoneNumberId, accessToken) {
  if (!phoneNumberId || !accessToken) {
    return { ok: false, error: 'Missing phoneNumberId or accessToken.' };
  }
  try {
    const res = await fetch(`${GRAPH_BASE}/${phoneNumberId}?fields=${PHONE_FIELDS}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const json = await res.json();
    if (!res.ok) {
      return { ok: false, error: json?.error?.message || `Graph API error (HTTP ${res.status})` };
    }
    if (!json.display_phone_number) return { ok: false, error: NOT_A_PHONE_ID };
    return { ok: true, displayName: json.verified_name || json.display_phone_number, raw: json };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// `override` ({ phoneNumberId, accessToken }), when given, sends via THAT
// exact number/token instead of the office's primary one - used when a
// candidate's conversation arrived through a secondary number (see
// db/index.js office_secondary_numbers, flowEngine.js) so the reply goes
// back out the SAME number they messaged, keeping it the same WhatsApp
// chat thread on their phone rather than appearing from an unrelated
// contact. Every existing caller that doesn't pass this behaves exactly as
// before - office's primary credentials, unchanged.
async function postMessage(city, payload, override) {
  const office = getOfficeByCity(city);
  const phoneNumberId = override?.phoneNumberId || office?.phone_number_id;
  const accessToken = override?.accessToken || office?.access_token;
  if (!phoneNumberId || !accessToken) {
    throw new Error(`Office "${city}" has no configured WhatsApp credentials.`);
  }

  const res = await fetch(`${GRAPH_BASE}/${phoneNumberId}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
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

async function sendText(city, to, body, override) {
  return postMessage(city, { to, type: 'text', text: { body } }, override);
}

// Reply buttons: up to 3 tappable options. Each button's `id` is what comes
// back in the webhook's interactive.button_reply.id when tapped - the
// caller is responsible for choosing ids the message handler understands.
// Per WhatsApp API limits: max 3 buttons, each title max 20 characters.
async function sendInteractiveButtons(city, to, { body, buttons }, override) {
  return postMessage(
    city,
    {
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
    },
    override
  );
}

// List message: for 4+ options where reply buttons (max 3) don't fit.
// `sections` is [{ title?, rows: [{ id, title, description? }] }] - max 10
// rows total across all sections; each row title max 24 characters.
async function sendInteractiveList(city, to, { body, buttonLabel, sections }, override) {
  return postMessage(
    city,
    {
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
    },
    override
  );
}

// Meta's two-step media download flow: resolve the media ID to a temporary
// signed URL, then fetch the binary with the same access token. `override`
// (see postMessage above) - a candidate's CV sent via a secondary number
// must be downloaded with THAT number's token, not the office's primary
// one (a media id is scoped to whichever WABA actually received it).
async function downloadMedia(city, mediaId, override) {
  const office = getOfficeByCity(city);
  const accessToken = override?.accessToken || office?.access_token;
  if (!accessToken) {
    throw new Error(`Office "${city}" has no configured access token.`);
  }

  const metaRes = await fetch(`${GRAPH_BASE}/${mediaId}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const meta = await metaRes.json();
  if (!metaRes.ok) {
    throw new Error(meta?.error?.message || `Failed to resolve media (HTTP ${metaRes.status})`);
  }

  const fileRes = await fetch(meta.url, {
    headers: { Authorization: `Bearer ${accessToken}` },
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
async function uploadMedia(city, { buffer, mimeType, filename }, override) {
  const office = getOfficeByCity(city);
  const phoneNumberId = override?.phoneNumberId || office?.phone_number_id;
  const accessToken = override?.accessToken || office?.access_token;
  if (!phoneNumberId || !accessToken) {
    throw new Error(`Office "${city}" has no configured WhatsApp credentials.`);
  }

  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('file', new Blob([buffer], { type: mimeType }), filename || 'upload');

  const res = await fetch(`${GRAPH_BASE}/${phoneNumberId}/media`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}` },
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
async function sendMediaMessage(city, to, { mediaId, type, filename }, override) {
  const kind = type === 'image' || type === 'audio' ? type : 'document';
  const payload = { [kind]: { id: mediaId, ...(kind === 'document' && filename ? { filename } : {}) } };
  return postMessage(city, { to, type: kind, ...payload }, override);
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
  listSecondaryNumbers,
  addSecondaryNumber,
  removeSecondaryNumber,
  getSecondaryNumber,
  upsertOfficeCredentials,
  setOfficeDriveFolder,
  setOfficeWabaId,
  setOfficeBotEnabled,
  subscribeAppToWaba,
  getWabaSubscribedApps,
  exchangeEmbeddedSignupCode,
  uploadMedia,
  sendMediaMessage,
  verifyOfficeConnection,
  verifySecondaryNumberConnection,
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
