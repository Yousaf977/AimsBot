const { db } = require('../db');
const whatsapp = require('./whatsapp');
const metaMessaging = require('./metaMessaging');
const mediaStore = require('./mediaStore');
const audioTranscode = require('./audioTranscode');
const leadsService = require('./leads');
const learning = require('./learning');
const { logMessage } = require('../conversation/state');

const SOCIAL_CHANNELS = ['messenger', 'instagram'];

// "Interact with HR" (the candidate-facing menu option that asked for a city
// and set `conversation.office`) has been removed entirely - nothing ever
// sets `office`/routes a Messenger/Instagram conversation to a specific city
// via that path anymore. Per explicit instruction, Social Media Chats is
// office-scoped instead by `completed_city` - the living city a candidate
// picked and finished applying under (see conversation/flowEngine.js
// finalizeApplication, set for every channel, WhatsApp included) - so an
// office's HR only sees Instagram/Messenger chats from candidates who
// actually applied to THEM, not every DM company-wide. A chat that hasn't
// completed an application yet (`completed_city` still NULL - just an
// ordinary FAQ conversation, or mid-application) belongs to no office yet,
// so only a true root admin (unscoped) sees it; once they finish applying,
// it appears for that specific office's HR/restricted_admin too, same as
// every other office-scoped list in this file.

// Recovers the raw Messenger/Instagram recipient id from our internal
// `contact_id` (e.g. "messenger:12345" -> "12345") - the prefix exists only
// to keep contact ids unique across channels, Meta's Send API needs the bare
// platform id.
function rawRecipientId(contactId, channel) {
  return contactId.slice(channel.length + 1);
}

// Shared text-send helper for Messenger/Instagram - used by both the
// office-scoped sendHumanReply (once a chat's been escalated + assigned a
// city) and the company-wide sendSocialReply (the Social Media Chats tab,
// unescalated chats included).
async function sendViaMeta(channel, contactId, text) {
  const result = await metaMessaging.sendText(channel, rawRecipientId(contactId, channel), text);
  return result?.message_id || null;
}

// Shared media-send helper for Messenger/Instagram. Meta's Send API fetches
// the file FROM a public URL we give it (unlike WhatsApp's separate
// upload-then-send step), so `logText` (the already-saved mediaStore path -
// see prepareMediaForSend below) needs to become an absolute, internet-
// reachable address first.
async function sendMediaViaMeta(channel, contactId, { logText, displayType }) {
  const publicBase = (process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
  if (!publicBase) {
    throw new Error('PUBLIC_BASE_URL is not configured - cannot send media to Instagram/Messenger.');
  }
  const result = await metaMessaging.sendAttachment(channel, rawRecipientId(contactId, channel), {
    url: `${publicBase}${logText}`,
    type: displayType,
  });
  return result?.message_id || null;
}

function rowToConversation(r) {
  let name = null;
  let username = null;
  let data = {};
  try {
    data = JSON.parse(r.data || '{}') || {};
    name = data.name || null;
    // Instagram/Messenger's own profile name/handle (see conversation/
    // flowEngine.js) - shown as a fallback when the candidate hasn't given
    // their real name via the apply flow yet.
    username = data.profileUsername || null;
  } catch {
    /* ignore malformed data blob */
  }
  return {
    contactId: r.contact_id,
    channel: r.channel,
    office: r.office,
    stage: r.stage,
    humanTakeover: !!r.human_takeover,
    escalationPending: !!r.escalation_pending,
    unread: !!r.unread,
    lastActiveAt: r.last_active_at,
    name,
    username,
    lastMessage: r.last_message,
    lastDirection: r.last_direction,
    lastTs: r.last_ts,
    // Powers the Scheduled/Unscheduled filter in both the Conversations tab
    // (WhatsApp) and the Social Media Chats tab (Instagram/Messenger) - see
    // CONVERSATION_SELECT's CASE expression above for how each channel's
    // interview_date is correctly resolved.
    scheduled: r.interview_date != null,
    interviewDate: r.interview_date || null,
    // What the candidate told the bot in this same chat - for the chat
    // screen's details panel.
    applicationCompleted: !!r.application_completed,
    position: data.jobTitle || null,
    email: data.email || null,
    phone: data.phone || null,
    city: r.completed_city || data.livingCity || null,
    cvLink: data.cvLink || null,
  };
}

// Resolves the same (phone, living_city) pair leadsService/flowEngine.js
// itself uses to file a candidate's lead (see resolveCandidatePhone/
// finalizeApplication) - WhatsApp's contact_id IS the phone and `office` IS
// the living city directly, but Instagram/Messenger never expose a real
// phone number, so their candidate's phone (captured during APPLY_PHONE) and
// living city (completed_city, set once they finish applying - see the
// SOCIAL_CHANNELS comment above) live in c.data/c.completed_city instead.
// One shared CASE expression here (rather than two separate SELECTs) is what
// lets listConversations and listSocialConversations both correctly resolve
// "does this contact have an interview scheduled" from the exact same
// CONVERSATION_SELECT fragment, with no risk of the two drifting apart.
const CONVERSATION_SELECT = `
  c.contact_id, c.channel, c.office, c.stage, c.human_takeover, c.escalation_pending, c.unread, c.last_active_at, c.data,
  c.application_completed, c.completed_city,
  (SELECT message FROM message_logs m WHERE m.phone = c.contact_id ORDER BY m.id DESC LIMIT 1) AS last_message,
  (SELECT direction FROM message_logs m WHERE m.phone = c.contact_id ORDER BY m.id DESC LIMIT 1) AS last_direction,
  (SELECT ts FROM message_logs m WHERE m.phone = c.contact_id ORDER BY m.id DESC LIMIT 1) AS last_ts,
  (SELECT interview_date FROM leads l
     WHERE l.phone = CASE WHEN c.channel = 'whatsapp' THEN c.contact_id ELSE json_extract(c.data, '$.phone') END
       AND l.living_city = CASE WHEN c.channel = 'whatsapp' THEN c.office ELSE c.completed_city END
     ORDER BY l.updated_at DESC LIMIT 1) AS interview_date
`;

// A reusable "office scope" clause for either a single city string, an array
// of permitted cities (restricted_admin), or null (true root admin - no
// filter, sees every office). Shared between listSocialConversations and
// getUnreadCounts so the two can never drift out of sync with each other.
function officeScopeClause(officeScope, column = 'office') {
  if (Array.isArray(officeScope)) {
    if (!officeScope.length) return { clause: '0', params: [] }; // empty permitted list -> never matches
    return { clause: `${column} IN (${officeScope.map(() => '?').join(',')})`, params: [...officeScope] };
  }
  if (officeScope) return { clause: `${column} = ?`, params: [officeScope] };
  return { clause: '1', params: [] }; // unscoped - true root admin, sees everything
}

// One row per contact IN THIS OFFICE ONLY, with a preview of their most
// recent message, ordered newest-first - the Admin Panel polls this
// repeatedly for a live inbox view. `office` is always derived server-side
// from whoever is logged in (see routes/admin.js resolveOfficeFor) - never
// trusted directly from a request. WhatsApp-only - Instagram/Messenger never
// show up here, even once escalated to a specific office, so the two
// channels never visually mix and a WhatsApp-only office view never grows a
// stray Instagram/Messenger row (see listSocialConversations below, which is
// the only place those ever appear). `createdAfter` (ms epoch, optional)
// implements the Assign Roles "share existing history" toggle.
function listConversations(office, { createdAfter } = {}) {
  const params = [office];
  let cutoffClause = '';
  if (createdAfter) {
    cutoffClause = 'AND c.created_at >= ?';
    params.push(createdAfter);
  }
  const rows = db
    .prepare(
      `SELECT ${CONVERSATION_SELECT}
       FROM conversations c
       WHERE c.office = ? AND c.channel = 'whatsapp' ${cutoffClause}
       ORDER BY c.escalation_pending DESC, last_ts DESC`
    )
    .all(...params);
  return rows.map(rowToConversation);
}

// Social Media Chats tab - every Instagram/Messenger conversation, scoped by
// `completed_city` (see comment above SOCIAL_CHANNELS): a single city string
// (HR/restricted_admin narrowed to one), an array of permitted cities
// (restricted_admin, unnarrowed), or null (true root admin - sees every
// office, INCLUDING chats that haven't applied yet, where completed_city is
// still NULL - nobody's claimed those yet, so only company-wide oversight
// sees them).
function listSocialConversations({ officeScope, createdAfter } = {}) {
  const placeholders = SOCIAL_CHANNELS.map(() => '?').join(',');
  const { clause: scopeClause, params: scopeParams } = officeScopeClause(officeScope, 'c.completed_city');
  const params = [...SOCIAL_CHANNELS, ...scopeParams];
  let cutoffClause = '';
  if (createdAfter) {
    cutoffClause = 'AND c.created_at >= ?';
    params.push(createdAfter);
  }
  const rows = db
    .prepare(
      `SELECT ${CONVERSATION_SELECT}
       FROM conversations c
       WHERE c.channel IN (${placeholders}) AND ${scopeClause} ${cutoffClause}
       ORDER BY c.escalation_pending DESC, last_ts DESC`
    )
    .all(...params);
  return rows.map(rowToConversation);
}

// Confirms a contact actually belongs to the resolved office before
// returning/mutating anything for it - without this, a guessed contact_id
// from another office would leak across the boundary this feature exists
// to enforce, even for a legitimately logged-in HR account. WhatsApp-only
// (see listConversations) - an Instagram/Messenger contact_id is never a
// valid target here, even if it's been escalated to this exact office; use
// assertIsSocialContact/the /social-chats routes for those instead.
// `createdAfter` (optional, ms epoch) additionally enforces the Assign Roles
// "share existing history" toggle - a conversation that started before this
// account's own creation is treated as not found, exactly like it belonging
// to a different office would be.
function assertContactBelongsToOffice(contactId, office, createdAfter) {
  const row = db
    .prepare("SELECT created_at, channel FROM conversations WHERE contact_id = ? AND office = ? AND channel = 'whatsapp'")
    .get(contactId, office);
  if (!row) throw new Error('Conversation not found for this office.');
  if (createdAfter && row.created_at < createdAfter) {
    throw new Error('Conversation not found for this office.');
  }
  return row.channel;
}

// Social Media Chats equivalent of assertContactBelongsToOffice - validates
// the contact is a real Instagram/Messenger conversation AND belongs to this
// caller's office scope by `completed_city` (string/array/null - same
// semantics as listSocialConversations above) - kept consistent with the
// list so a guessed contact_id belonging to a DIFFERENT office (or one that
// hasn't applied anywhere yet) can never be replied to or opened through
// these routes even if it was never shown in the list to begin with.
function assertIsSocialContact(contactId, officeScope, createdAfter) {
  const placeholders = SOCIAL_CHANNELS.map(() => '?').join(',');
  const { clause: scopeClause, params: scopeParams } = officeScopeClause(officeScope, 'completed_city');
  const row = db
    .prepare(
      `SELECT created_at, channel FROM conversations
       WHERE contact_id = ? AND channel IN (${placeholders}) AND ${scopeClause}`
    )
    .get(contactId, ...SOCIAL_CHANNELS, ...scopeParams);
  if (!row) throw new Error('Conversation not found.');
  if (createdAfter && row.created_at < createdAfter) {
    throw new Error('Conversation not found.');
  }
  return row.channel;
}

// Opening a chat clears `unread` (standard read semantics - see
// conversation/flowEngine.js/state.js for where it's set) but deliberately
// NOT `escalation_pending` - HR could open a chat, get distracted, and move
// on without actually answering; that flag only clears once a genuine reply
// goes out (see sendHumanReply/sendSocialReply below).
// `markRead: false` is for background polls of an already-open thread -
// `unread` is shared by every HR user, so clearing it on each 1.5s poll would
// hide new messages from everyone else (routes pass ?markRead=0).
function readThreadRows(contactId, limit, { markRead = true } = {}) {
  if (markRead) db.prepare('UPDATE conversations SET unread = 0 WHERE contact_id = ?').run(contactId);
  const rows = db
    .prepare('SELECT id, ts, direction, message, status, status_detail FROM message_logs WHERE phone = ? ORDER BY id DESC LIMIT ?')
    .all(contactId, limit);
  return rows.reverse();
}

function getThread(contactId, office, limit = 300, createdAfter, options) {
  assertContactBelongsToOffice(contactId, office, createdAfter);
  return readThreadRows(contactId, limit, options);
}

function getSocialThread(contactId, officeScope, limit = 300, createdAfter, options) {
  assertIsSocialContact(contactId, officeScope, createdAfter);
  return readThreadRows(contactId, limit, options);
}

function setHumanTakeover(contactId, office, enabled, createdAfter) {
  assertContactBelongsToOffice(contactId, office, createdAfter);
  db.prepare('UPDATE conversations SET human_takeover = ? WHERE contact_id = ?').run(enabled ? 1 : 0, contactId);
}

function setSocialHumanTakeover(contactId, officeScope, enabled, createdAfter) {
  assertIsSocialContact(contactId, officeScope, createdAfter);
  db.prepare('UPDATE conversations SET human_takeover = ? WHERE contact_id = ?').run(enabled ? 1 : 0, contactId);
}

// An office can now have more than one real WhatsApp number (see
// office_secondary_numbers in db/index.js) - a candidate's thread remembers
// which exact number they messaged in via conversations.inbound_phone_number_id
// (set by flowEngine.js on inbound), so HR's manual replies here must go back
// out via that SAME number, not the office's primary one, or the candidate
// would see the reply arrive from an unrelated WhatsApp contact.
function resolveOverrideForContact(contactId) {
  const row = db.prepare('SELECT inbound_phone_number_id FROM conversations WHERE contact_id = ?').get(contactId);
  if (!row?.inbound_phone_number_id) return undefined;
  const secondary = whatsapp.getSecondaryNumber(row.inbound_phone_number_id);
  return secondary ? { phoneNumberId: secondary.phone_number_id, accessToken: secondary.access_token } : undefined;
}

// Replying as a human always puts the chat into human takeover first
// (synchronously, before any await) - otherwise, with several HR users, one
// could reply while takeover is off and the bot would keep answering too.
function ensureHumanTakeover(contactId) {
  db.prepare('UPDATE conversations SET human_takeover = 1 WHERE contact_id = ? AND human_takeover = 0').run(contactId);
}

// Sends a message AS the human agent, bypassing the bot entirely - turns
// human_takeover on for this contact if it wasn't already. Reuses the exact same sender the bot itself uses for that
// contact's channel (WhatsApp, Messenger, or Instagram - see
// assertContactBelongsToOffice) so the candidate sees no difference in how
// the message arrives.
async function sendHumanReply(contactId, office, text, createdAfter) {
  const channel = assertContactBelongsToOffice(contactId, office, createdAfter);
  ensureHumanTakeover(contactId);
  let waMessageId = null;
  if (channel === 'whatsapp') {
    const result = await whatsapp.sendText(office, contactId, text, resolveOverrideForContact(contactId));
    waMessageId = result?.messages?.[0]?.id || null;
  } else {
    waMessageId = await sendViaMeta(channel, contactId, text);
  }
  logMessage({ office, phone: contactId, direction: 'out', message: text, waMessageId });
  // An actual reply is what resolves a pending HR escalation - not just HR
  // opening the chat (see getThread) - so the inbox's blinking/pinned-to-top
  // highlight only clears once the candidate has genuinely been answered.
  db.prepare('UPDATE conversations SET escalation_pending = 0 WHERE contact_id = ?').run(contactId);
  learning.attachHrReplyAsSuggestion(contactId, text);
}

// Social Media Chats equivalent of sendHumanReply - always Messenger/
// Instagram by definition, so this is simpler: no WhatsApp branch needed at
// all. `office` in the message_logs row is set to the channel name itself
// (matching how routes/webhook.js already logs INBOUND messages for these
// same conversations). `officeScope` enforces the same office isolation as
// getSocialThread/setSocialHumanTakeover.
async function sendSocialReply(contactId, officeScope, text, createdAfter) {
  const channel = assertIsSocialContact(contactId, officeScope, createdAfter);
  ensureHumanTakeover(contactId);
  const waMessageId = await sendViaMeta(channel, contactId, text);
  logMessage({ office: channel, phone: contactId, direction: 'out', message: text, waMessageId });
  db.prepare('UPDATE conversations SET escalation_pending = 0 WHERE contact_id = ?').run(contactId);
  learning.attachHrReplyAsSuggestion(contactId, text);
}

// Shared prep for sendHumanMediaReply/sendSocialMediaReply: transcodes audio
// if needed (WhatsApp-only - callers must reject audio for other channels
// before calling this) and saves the dashboard's own mediaStore copy. Returns
// everything each caller needs to actually send it.
async function prepareMediaForSend({ buffer, mimeType, filename, type }, { needsWhatsAppTranscode }) {
  // WhatsApp only accepts audio in a handful of formats (AAC/MP4/MPEG/AMR/
  // OGG/Opus) - a browser's MediaRecorder can only produce audio/webm (or
  // similar), which Meta rejects outright (error #100), so a voice note gets
  // transcoded to Ogg Opus - the same format real WhatsApp clients use for
  // voice notes - before it's ever uploaded. Anything already compatible
  // (e.g. an existing .mp3/.ogg file picked via the file input) passes
  // through untouched.
  let uploadBuffer = buffer;
  let uploadMimeType = mimeType;
  if (needsWhatsAppTranscode && type === 'audio' && !audioTranscode.isWhatsAppCompatibleAudio(mimeType)) {
    uploadBuffer = await audioTranscode.transcodeToOggOpus(buffer);
    uploadMimeType = 'audio/ogg';
  }

  // For the dashboard's OWN copy: audio is stored as MP3 regardless of what
  // was sent to WhatsApp (which needs Ogg/Opus) - Chrome's <audio> element
  // has a long-standing weak spot reliably playing back Opus-in-Ogg (can
  // silently fail even on a structurally valid file), while MP3 has
  // universal <audio> support. Image/document previews store exactly what
  // was sent, unchanged.
  let storeBuffer = uploadBuffer;
  let storeMimeType = uploadMimeType;
  if (type === 'audio') {
    storeBuffer = await audioTranscode.transcodeToMp3(uploadBuffer);
    storeMimeType = 'audio/mpeg';
  }

  const id = mediaStore.saveMedia({ buffer: storeBuffer, mimeType: storeMimeType, filename });
  const displayType = type === 'image' || type === 'audio' ? type : 'document';
  const logText = `/api/media/${id}?type=${displayType}&name=${encodeURIComponent(filename || 'file')}`;

  return { uploadBuffer, uploadMimeType, displayType, logText };
}

// Lets HR attach an image/document from their own device while a chat is in
// human takeover - uploads the file to the candidate's actual platform
// (required to actually send it), AND saves a copy in our own DB (mediaStore)
// so the dashboard itself has a real, permanent link to display - the same
// "as is" rendering already used for candidate-sent media, via MessageContent
// in ConversationsInbox.jsx. Deliberately not Google Drive - that's a single
// shared OAuth token that gets invalidated whenever "Sign in with Google" is
// redone in another environment, which previously broke every chat preview.
async function sendHumanMediaReply(contactId, office, { buffer, mimeType, filename, type }, createdAfter) {
  const channel = assertContactBelongsToOffice(contactId, office, createdAfter);
  ensureHumanTakeover(contactId);

  // Voice notes aren't wired up for Instagram/Messenger yet (the dashboard's
  // mic button is already hidden for those channels - this is the
  // server-side backstop for anyone hitting the route directly).
  if (channel !== 'whatsapp' && type === 'audio') {
    throw new Error("Voice notes aren't supported for Instagram/Messenger yet.");
  }

  const { uploadBuffer, uploadMimeType, displayType, logText } = await prepareMediaForSend(
    { buffer, mimeType, filename, type },
    { needsWhatsAppTranscode: channel === 'whatsapp' }
  );

  let sentMessageId = null;
  if (channel === 'whatsapp') {
    const override = resolveOverrideForContact(contactId);
    const mediaId = await whatsapp.uploadMedia(office, { buffer: uploadBuffer, mimeType: uploadMimeType, filename }, override);
    const result = await whatsapp.sendMediaMessage(office, contactId, { mediaId, type, filename }, override);
    sentMessageId = result?.messages?.[0]?.id || null;
  } else {
    sentMessageId = await sendMediaViaMeta(channel, contactId, { logText, displayType });
  }

  logMessage({ office, phone: contactId, direction: 'out', message: logText, waMessageId: sentMessageId });
  // Same reasoning as sendHumanReply - a media reply is still a real reply.
  db.prepare('UPDATE conversations SET escalation_pending = 0 WHERE contact_id = ?').run(contactId);
}

// Social Media Chats equivalent of sendHumanMediaReply - always Messenger/
// Instagram, so no WhatsApp branch and audio is unconditionally rejected.
async function sendSocialMediaReply(contactId, officeScope, { buffer, mimeType, filename, type }, createdAfter) {
  const channel = assertIsSocialContact(contactId, officeScope, createdAfter);
  ensureHumanTakeover(contactId);

  if (type === 'audio') {
    throw new Error("Voice notes aren't supported for Instagram/Messenger yet.");
  }

  const { displayType, logText } = await prepareMediaForSend({ buffer, mimeType, filename, type }, { needsWhatsAppTranscode: false });
  const sentMessageId = await sendMediaViaMeta(channel, contactId, { logText, displayType });

  logMessage({ office: channel, phone: contactId, direction: 'out', message: logText, waMessageId: sentMessageId });
  db.prepare('UPDATE conversations SET escalation_pending = 0 WHERE contact_id = ?').run(contactId);
}

// Powers the sidebar's unread-count badges (see routes/admin.js
// GET /unread-counts). `officeScope` is a city string, an array of cities,
// or null - exactly what routes/admin.js's resolveOfficeScopeFor already
// produces, applied identically to BOTH counts below so a restricted_admin/
// HR account only ever gets counted against what it can actually see in
// EITHER tab - the exact same office isolation as listConversations/
// listSocialConversations. `includeSocial` gates the socialChats count
// separately, since that's its own grantable permission for a
// restricted_admin (see routes/admin.js SECTION_KEYS "socialchats") - HR
// (office role) always gets both.
function getUnreadCounts({ officeScope, includeConversations, includeSocial, createdAfter }) {
  let conversations = 0;
  if (includeConversations) {
    const { clause: scopeClause, params: scopeParams } = officeScopeClause(officeScope);
    // WhatsApp-only, matching listConversations exactly - an Instagram/
    // Messenger chat (even an escalated one) must never blink this badge;
    // it's counted under socialChats instead (see below).
    const clauses = ['unread = 1', "channel = 'whatsapp'", scopeClause];
    const params = [...scopeParams];
    if (createdAfter) {
      clauses.push('created_at >= ?');
      params.push(createdAfter);
    }
    conversations = db.prepare(`SELECT COUNT(*) AS n FROM conversations WHERE ${clauses.join(' AND ')}`).get(...params).n;
  }

  let socialChats = 0;
  if (includeSocial) {
    // Matches listSocialConversations exactly - scoped by completed_city
    // (see comment above SOCIAL_CHANNELS).
    const placeholders = SOCIAL_CHANNELS.map(() => '?').join(',');
    const { clause: scopeClause, params: scopeParams } = officeScopeClause(officeScope, 'completed_city');
    const clauses = ['unread = 1', `channel IN (${placeholders})`, scopeClause];
    const params = [...SOCIAL_CHANNELS, ...scopeParams];
    if (createdAfter) {
      clauses.push('created_at >= ?');
      params.push(createdAfter);
    }
    socialChats = db.prepare(`SELECT COUNT(*) AS n FROM conversations WHERE ${clauses.join(' AND ')}`).get(...params).n;
  }

  return { conversations, socialChats };
}

// Powers the top-right notification bell's dropdown - the actual preview
// list behind the counts getUnreadCounts already computes (same scoping,
// same unread/channel/office rules, just returning rows instead of a
// number). Combines both pools (WhatsApp/escalated-social under
// "conversations", unescalated Instagram/Messenger under "socialChats")
// into one chronological list so "every new chat" shows up in one place,
// tagged with `kind` so the frontend knows which tab a click should open.
function listUnreadPreviews({ officeScope, includeConversations, includeSocial, createdAfter, limit = 20 }) {
  const items = [];

  if (includeConversations) {
    const { clause: scopeClause, params: scopeParams } = officeScopeClause(officeScope);
    const clauses = ['c.unread = 1', "c.channel = 'whatsapp'", scopeClause];
    const params = [...scopeParams];
    if (createdAfter) {
      clauses.push('c.created_at >= ?');
      params.push(createdAfter);
    }
    const rows = db
      .prepare(`SELECT ${CONVERSATION_SELECT} FROM conversations c WHERE ${clauses.join(' AND ')} ORDER BY last_ts DESC LIMIT ?`)
      .all(...params, limit);
    items.push(...rows.map(rowToConversation).map((r) => ({ ...r, kind: 'conversations' })));
  }

  if (includeSocial) {
    const placeholders = SOCIAL_CHANNELS.map(() => '?').join(',');
    const { clause: scopeClause, params: scopeParams } = officeScopeClause(officeScope, 'c.completed_city');
    const clauses = ['c.unread = 1', `c.channel IN (${placeholders})`, scopeClause];
    const params = [...SOCIAL_CHANNELS, ...scopeParams];
    if (createdAfter) {
      clauses.push('c.created_at >= ?');
      params.push(createdAfter);
    }
    const rows = db
      .prepare(`SELECT ${CONVERSATION_SELECT} FROM conversations c WHERE ${clauses.join(' AND ')} ORDER BY last_ts DESC LIMIT ?`)
      .all(...params, limit);
    items.push(...rows.map(rowToConversation).map((r) => ({ ...r, kind: 'social' })));
  }

  items.sort((a, b) => (b.lastTs || 0) - (a.lastTs || 0));
  return items.slice(0, limit);
}

// Admin-only (see routes/admin.js - this lives below the requireAdmin gate,
// HR accounts can never reach it). Permanently removes a conversation and
// everything tied to it - the chat history, any call records/permission
// state, so no orphaned rows linger referencing a contact_id that no longer
// has a conversation. Deliberately does NOT touch the `leads` table (a
// candidate's application record is a separate, independent piece of data -
// see deleteLead in services/leads.js for that).
async function deleteConversation(contactId) {
  const row = db.prepare('SELECT channel, data FROM conversations WHERE contact_id = ?').get(contactId);
  if (!row) throw new Error('Conversation not found.');

  db.prepare('DELETE FROM message_logs WHERE phone = ?').run(contactId);
  db.prepare('DELETE FROM calls WHERE contact_id = ?').run(contactId);
  db.prepare('DELETE FROM call_permissions WHERE contact_id = ?').run(contactId);
  db.prepare('DELETE FROM conversations WHERE contact_id = ?').run(contactId);

  // Per explicit instruction: deleting a conversation/social chat also
  // removes the matching candidate application(s) - which is what powers
  // the Leads tab, Scheduled Interviews (leads with an interview_date), and
  // the Analytics Dashboard's totals/Recent Leads, all backed by the same
  // `leads` table (see leadsService.deleteLeadsByPhone). WhatsApp's
  // contact_id IS the candidate's real phone number already; Instagram/
  // Messenger never expose one, so their lead (if any) is filed under
  // whatever phone number the candidate typed in during APPLY_PHONE (see
  // conversation/flowEngine.js resolveCandidatePhone) - recovered here from
  // the conversation's own saved data, not the contact_id itself.
  let data = {};
  try {
    data = JSON.parse(row.data || '{}');
  } catch {
    /* ignore malformed data blob */
  }
  const leadPhone = row.channel === 'whatsapp' ? contactId : data.phone || null;
  if (leadPhone) await leadsService.deleteLeadsByPhone(leadPhone);
}

module.exports = {
  listConversations,
  listSocialConversations,
  getThread,
  getSocialThread,
  setHumanTakeover,
  setSocialHumanTakeover,
  sendHumanReply,
  sendSocialReply,
  sendHumanMediaReply,
  sendSocialMediaReply,
  getUnreadCounts,
  listUnreadPreviews,
  deleteConversation,
  assertContactBelongsToOffice,
  assertIsSocialContact,
  officeScopeClause,
};
