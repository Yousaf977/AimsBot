const { getConfig } = require('../db');

// Shared send/receive helpers for Facebook Messenger and Instagram DMs.
//
// These two are NOT on the same API host, despite otherwise near-identical
// payload shapes:
//  - Messenger uses a Page Access Token against the classic Facebook Graph
//    API (graph.facebook.com), authenticated via Facebook Login.
//  - Instagram here uses the newer standalone "Instagram API with Instagram
//    Login" - its tokens are prefixed "IGAA" and only work against
//    graph.instagram.com, a separate host from the Facebook Graph API.
// Using the wrong host for an IGAA token fails, so `channel` picks the host.

const GRAPH_VERSION = process.env.META_GRAPH_API_VERSION || 'v18.0';
const FACEBOOK_GRAPH_BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;
const INSTAGRAM_GRAPH_BASE = `https://graph.instagram.com/${GRAPH_VERSION}`;

function getAccessToken(channel) {
  const key = channel === 'instagram' ? 'instagram_access_token' : 'messenger_page_access_token';
  return getConfig(key, '');
}

function getGraphBase(channel) {
  return channel === 'instagram' ? INSTAGRAM_GRAPH_BASE : FACEBOOK_GRAPH_BASE;
}

async function sendText(channel, recipientId, body) {
  const accessToken = getAccessToken(channel);
  if (!accessToken) throw new Error(`No access token configured for ${channel}.`);

  const res = await fetch(`${getGraphBase(channel)}/me/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      recipient: { id: recipientId },
      message: { text: body },
      messaging_type: 'RESPONSE',
    }),
  });

  const json = await res.json();
  if (!res.ok) {
    throw new Error(json?.error?.message || `Failed to send ${channel} message (HTTP ${res.status})`);
  }
  return json;
}

// Sends an image/document reply from the dashboard (see services/
// conversationsAdmin.js sendHumanMediaReply) - the Send API takes a public
// URL it fetches from directly (unlike WhatsApp's separate upload-then-send
// step), so `url` must be a real, internet-reachable address (see
// PUBLIC_BASE_URL in .env), not a relative path. Internal media `type`
// values ("image"/"document") map onto the Send API's own type names -
// "document" becomes "file", "image" passes through unchanged. Voice notes
// aren't supported here yet (see sendHumanMediaReply's explicit guard).
function toSendApiAttachmentType(type) {
  return type === 'document' ? 'file' : type;
}

async function sendAttachment(channel, recipientId, { url, type }) {
  const accessToken = getAccessToken(channel);
  if (!accessToken) throw new Error(`No access token configured for ${channel}.`);

  const res = await fetch(`${getGraphBase(channel)}/me/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      recipient: { id: recipientId },
      message: { attachment: { type: toSendApiAttachmentType(type), payload: { url, is_reusable: false } } },
      messaging_type: 'RESPONSE',
    }),
  });

  const json = await res.json();
  if (!res.ok) {
    throw new Error(json?.error?.message || `Failed to send ${channel} attachment (HTTP ${res.status})`);
  }
  return json;
}

// Messenger/Instagram attachment payloads already carry a direct, temporary
// download URL - unlike WhatsApp there's no separate media-ID resolve step.
async function downloadAttachment(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to download attachment (HTTP ${res.status})`);
  const arrayBuffer = await res.arrayBuffer();
  return {
    buffer: Buffer.from(arrayBuffer),
    mimeType: res.headers.get('content-type') || 'application/octet-stream',
  };
}

// GET /me confirms the access token is valid and returns the account name,
// for the Admin Panel's "Test Connection" button. Instagram's standalone
// tokens return `username` instead of Messenger's Page `name`.
async function verifyConnection(channel) {
  const accessToken = getAccessToken(channel);
  if (!accessToken) return { ok: false, error: 'No access token configured.' };

  const fields = channel === 'instagram' ? 'username,name,id' : 'name,id';

  try {
    const res = await fetch(`${getGraphBase(channel)}/me?fields=${fields}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const json = await res.json();
    if (!res.ok) {
      return { ok: false, error: json?.error?.message || `Graph API error (HTTP ${res.status})` };
    }
    return { ok: true, name: json.username || json.name, id: json.id };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// Resolves a candidate's real Instagram/Messenger profile name straight from
// Meta's Graph API - the inbound webhook payload only ever carries their raw
// PSID/IGSID, never a name or handle, so without this the dashboard would
// have nothing better to show than that numeric id until the candidate
// happens to give their name via the apply flow (see conversation/
// flowEngine.js, which calls this once per contact and caches the result).
// Instagram's Graph API exposes a real `username` (their @handle); Messenger
// only ever exposes `name` (their Facebook display name) - never fatal, a
// missing token or a Graph API error just means no profile info is shown.
async function getProfile(channel, recipientId) {
  const accessToken = getAccessToken(channel);
  if (!accessToken) return null;

  const fields = channel === 'instagram' ? 'username,name' : 'name';
  try {
    const res = await fetch(`${getGraphBase(channel)}/${recipientId}?fields=${fields}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const json = await res.json();
    if (!res.ok) return null;
    return { username: json.username || null, name: json.name || null };
  } catch {
    return null;
  }
}

// Public reply directly under a Facebook/Instagram POST COMMENT (as opposed
// to a DM) - visible to everyone, so services/commentHandling.js only ever
// calls this with an answer that's already safe to say publicly (a plain
// FAQ pulled from the same public knowledge base the DM flow uses). The
// endpoint shape differs slightly per platform even though the request body
// is identical: Facebook nests replies under `/comments`, Instagram under
// its own `/replies`.
async function sendCommentReply(channel, commentId, text) {
  const accessToken = getAccessToken(channel);
  if (!accessToken) throw new Error(`No access token configured for ${channel}.`);

  const endpoint = channel === 'instagram' ? `${INSTAGRAM_GRAPH_BASE}/${commentId}/replies` : `${FACEBOOK_GRAPH_BASE}/${commentId}/comments`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: text }),
  });

  const json = await res.json();
  if (!res.ok) {
    throw new Error(json?.error?.message || `Failed to reply to ${channel} comment (HTTP ${res.status})`);
  }
  return json;
}

// Meta's "private reply" - answers a public comment by opening (or
// continuing) a real DM thread with the commenter and delivering `text`
// there, instead of posting publicly. Needs only the comment id - Meta
// resolves which user to message internally, so we never have to know
// their PSID/IGSID up front. Once they reply to that DM, their message
// arrives as a completely ordinary `messaging` webhook event carrying their
// real PSID/IGSID, at which point the normal bot flow (flowEngine.js) takes
// over exactly as if they'd messaged the Page/IG account directly - a
// private reply just needs Meta's "Private Replies" feature turned on for
// the Page (Page Settings > Messaging) in addition to the API permission.
async function sendPrivateReply(channel, commentId, text) {
  const accessToken = getAccessToken(channel);
  if (!accessToken) throw new Error(`No access token configured for ${channel}.`);

  const res = await fetch(`${getGraphBase(channel)}/${commentId}/private_replies`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: text }),
  });

  const json = await res.json();
  if (!res.ok) {
    throw new Error(json?.error?.message || `Failed to send a private reply on ${channel} (HTTP ${res.status})`);
  }
  return json;
}

module.exports = {
  sendText,
  sendAttachment,
  downloadAttachment,
  verifyConnection,
  getProfile,
  sendCommentReply,
  sendPrivateReply,
  FACEBOOK_GRAPH_BASE,
  INSTAGRAM_GRAPH_BASE,
};
