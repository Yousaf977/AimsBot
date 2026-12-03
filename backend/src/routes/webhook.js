const express = require('express');
const crypto = require('crypto');
const { db, getConfig } = require('../db');
const { getOfficeByPhoneNumberId } = require('../services/whatsapp');
const { handleIncomingMessage } = require('../conversation/flowEngine');
const { updateMessageStatus, logMessage } = require('../conversation/state');
const callsAdmin = require('../services/callsAdmin');
const { normalizePakistaniPhone } = require('../utils/phone');
const webhookDedup = require('../services/webhookDedup');
const commentHandling = require('../services/commentHandling');

const router = express.Router();

// GET /api/webhook/whatsapp - Meta's one-time (and periodic) verification
// handshake, shared across ALL subscriptions on this app (WhatsApp, Page/
// Messenger, Instagram) - the verify token check is identical regardless of
// which product's webhook is being verified, so one handler covers all 3.
router.get('/whatsapp', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  // getConfig JSON-parses stored values, so an all-digit token comes back as
  // a number - compare as strings or Meta's verification always fails.
  const expectedToken = getConfig('verify_token');

  if (mode === 'subscribe' && expectedToken != null && String(token) === String(expectedToken)) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

// Defensive cap on inbound message text - this webhook is public (Meta
// calls it directly, no auth beyond the verify token on the GET handshake),
// so nothing stops a malformed or malicious POST from carrying a message
// body far larger than any real candidate would ever type. Regex/LLM/string
// processing downstream isn't written to expect megabyte-scale input, so
// truncating here (rather than trusting every caller of handleIncomingMessage
// to guard against it) is the one place that protects all 3 channels at once.
const MAX_MESSAGE_TEXT_LENGTH = 2000;

function truncateText(text) {
  if (typeof text !== 'string') return text;
  return text.length > MAX_MESSAGE_TEXT_LENGTH ? text.slice(0, MAX_MESSAGE_TEXT_LENGTH) : text;
}

function extractWhatsAppMedia(message) {
  if (message.type === 'document') {
    return { type: 'document', id: message.document.id, filename: message.document.filename };
  }
  if (message.type === 'image') {
    return { type: 'image', id: message.image.id, filename: null };
  }
  // Covers both voice notes and regular audio file sends - WhatsApp uses the
  // same "audio" message type for both (distinguished only by an internal
  // `voice` boolean we don't need for dashboard playback purposes).
  if (message.type === 'audio') {
    return { type: 'audio', id: message.audio.id, filename: null };
  }
  return null;
}

// Maps a tapped button/list row's stable `id` (assigned when we sent the
// interactive message - see flowEngine's buildWhatsAppInteractive) back to
// the exact plain-text value the existing text-based routing already knows
// how to handle, so tapping and typing both flow through the same,
// unmodified conversation logic.
const INTERACTIVE_ID_TO_TEXT = {
  menu_roles: '1',
  menu_locations: '2',
  menu_timings: '3',
  menu_salary: '4',
  // Not '5': a tap on an old menu mid-application must still reach HR,
  // and '5' there would be read as a field answer.
  menu_hr: 'connect with hr',
  city_faisalabad: 'Faisalabad',
  city_lahore: 'Lahore',
  city_islamabad: 'Islamabad',
  loc_faisalabad: 'Faisalabad',
  loc_lahore: 'Lahore',
  loc_islamabad: 'Islamabad',
  confirm_yes: 'yes',
  confirm_no: 'no',
  field_role: 'role',
  field_name: 'name',
  field_email: 'email',
  field_city: 'city',
};

// Reads whichever a tapped WhatsApp interactive message actually sent -
// `button_reply` (reply buttons) or `list_reply` (list messages) share the
// same { id, title } shape.
function resolveInteractiveText(message) {
  if (message.type !== 'interactive' || !message.interactive) return null;
  const tapped = message.interactive.button_reply || message.interactive.list_reply;
  if (!tapped || !tapped.id) return null;

  if (INTERACTIVE_ID_TO_TEXT[tapped.id]) return INTERACTIVE_ID_TO_TEXT[tapped.id];
  if (tapped.id.startsWith('role_')) return tapped.id.slice('role_'.length);
  // Unknown id (e.g. a stale button from before a redeploy) - fall back to
  // the button's visible title so the candidate isn't just stuck.
  return tapped.title || null;
}

// Meta identifies WHICH office number a WhatsApp message belongs to via
// entry[].changes[].value.metadata.phone_number_id - that's how we resolve
// office + Sheet tab routing per spec Section 3.
function handleWhatsAppPayload(body) {
  for (const entry of body.entry || []) {
    for (const change of entry.changes || []) {
      const value = change.value || {};
      const phoneNumberId = value.metadata?.phone_number_id;
      if (!phoneNumberId) continue;

      const office = getOfficeByPhoneNumberId(phoneNumberId);
      if (!office) {
        console.warn(`[webhook] Received WhatsApp message for unknown phone_number_id ${phoneNumberId}`);
        continue;
      }

      // Voice call events (Calling API) arrive under the SAME
      // whatsapp_business_account object but with value.calls instead of
      // value.messages - see services/callsAdmin.js handleIncomingCallEvent.
      for (const call of value.calls || []) {
        try {
          callsAdmin.handleIncomingCallEvent({ office, call });
        } catch (err) {
          console.error(`[webhook] Failed to handle call event (${office.city}):`, err);
        }
      }

      // Delivery/read receipts for OUR OWN outbound messages (WhatsApp-style
      // sent/delivered/read ticks in the Conversations inbox) - arrive as
      // value.statuses instead of value.messages, matched back to the
      // message_logs row that was created with this same wa_message_id when
      // it was originally sent (see conversation/state.js logMessage).
      for (const statusUpdate of value.statuses || []) {
        if (statusUpdate.id && statusUpdate.status) {
          // For a 'failed' status, Meta includes the real reason here (e.g.
          // "Message failed to send because more than 24 hours have passed
          // since the customer last replied") - captured so the dashboard
          // can show WHY a send failed instead of a bare warning icon.
          const errorDetail = statusUpdate.errors?.[0]?.title || statusUpdate.errors?.[0]?.message || null;
          updateMessageStatus(statusUpdate.id, statusUpdate.status, errorDetail);
        }
      }

      // A message HR typed MANUALLY from the WhatsApp Business app on the
      // phone (numbers connected in "coexistence" mode - Meta's
      // smb_message_echoes field). A human has replied, so the bot switches
      // itself off for that chat, exactly like an inbox reply does.
      for (const echo of value.message_echoes || []) {
        if (!echo.to || (echo.id && webhookDedup.alreadyProcessed(`echo:${echo.id}`))) continue;
        try {
          const contactId = normalizePakistaniPhone(echo.to);
          db.prepare('UPDATE conversations SET human_takeover = 1, escalation_pending = 0 WHERE contact_id = ?').run(contactId);
          const body = echo.text?.body || `[${echo.type || 'message'} sent from the WhatsApp Business app]`;
          logMessage({ office: office.city, phone: contactId, direction: 'out', message: truncateText(body), waMessageId: echo.id || null });
        } catch (err) {
          console.error(`[webhook] Failed to handle message echo (${office.city}):`, err);
        }
      }

      for (const message of value.messages || []) {
        // The office's own bot on/off toggle (see routes/admin.js POST
        // /offices/:city/bot-enabled) - paused offices are silently ignored,
        // same as an unknown phone_number_id above. Deliberately scoped to
        // just the message loop, not calls/statuses above, so call events
        // and delivery/read ticks keep working even while the bot is paused.
        if (!office.bot_enabled) continue;

        // Meta can redeliver the exact same message webhook more than once
        // (e.g. if our 200 ack was slow) - without this, a redelivery makes
        // the whole flowEngine run twice and sends the candidate a duplicate
        // reply. Real Meta payloads always carry an `id`; hand-built test
        // fixtures without one are simply never deduped (safe default).
        if (webhookDedup.alreadyProcessed(message.id)) continue;

        // A candidate's response to a call permission request is a distinct
        // interactive type, not a chat answer - it must never reach the
        // bot's normal conversation flow (flowEngine would otherwise try to
        // interpret "accept"/"reject" as a menu pick).
        if (message.type === 'interactive' && message.interactive?.type === 'call_permission_reply') {
          try {
            callsAdmin.recordPermissionReply(
              office.city,
              normalizePakistaniPhone(message.from),
              message.interactive.call_permission_reply
            );
          } catch (err) {
            console.error(`[webhook] Failed to record call permission reply (${office.city}):`, err);
          }
          continue;
        }

        const from = message.from;
        let rawText = null;
        if (message.type === 'text') rawText = message.text?.body;
        else if (message.type === 'button') rawText = message.button?.text || message.button?.payload; // template quick-reply
        else rawText = resolveInteractiveText(message);
        const text = truncateText(rawText);
        const media = extractWhatsAppMedia(message);

        // A 👍 reaction, sticker, location etc. carries neither text nor a
        // supported attachment - running it through the flow only produced a
        // confusing "I couldn't understand" / repeated prompt, so skip it.
        if (!(text && text.trim()) && !media) continue;

        // `office._inboundPhoneNumberId` is only set when this specific
        // message arrived via a SECONDARY number (see services/whatsapp.js
        // getOfficeByPhoneNumberId, db/index.js office_secondary_numbers) -
        // undefined for every normal primary-number message, exactly as
        // before this feature existed.
        handleIncomingMessage({
          channel: 'whatsapp',
          officeCity: office.city,
          from,
          text,
          media,
          inboundPhoneNumberId: office._inboundPhoneNumberId || null,
        }).catch((err) => {
          console.error(`[webhook] Failed to handle WhatsApp message from ${from} (${office.city}):`, err);
        });
      }
    }
  }
}

// Messenger/Instagram attachments already carry a direct download URL, and
// their payload shape is otherwise identical - one extractor covers both.
function extractMetaAttachment(message) {
  const attachment = message.attachments?.[0];
  if (!attachment || !attachment.payload?.url) return null;
  // Messenger's 👍 "like" and stickers arrive as image attachments - never a CV.
  if (attachment.payload.sticker_id || message.sticker_id) return null;
  return {
    type: attachment.type === 'image' ? 'image' : 'document',
    url: attachment.payload.url,
    filename: null,
  };
}

// Facebook Messenger and Instagram DMs share the same "Send/Receive API"
// payload shape (object: "page" vs "instagram", but identical entry[].
// messaging[] structure) - a single Page can be linked to one Instagram
// Business account, so both are treated as one shared, company-wide channel
// rather than per-office like WhatsApp.
function handleMetaMessagingPayload(body, channel) {
  // This channel's own bot on/off toggle (see routes/admin.js PUT /social
  // messengerBotEnabled/instagramBotEnabled) - Messenger and Instagram are
  // toggled independently since they're separate cards in the dashboard,
  // even though both share this same handler.
  const botEnabledKey = channel === 'messenger' ? 'messenger_bot_enabled' : 'instagram_bot_enabled';
  if (!getConfig(botEnabledKey, true)) return;

  for (const entry of body.entry || []) {
    for (const event of entry.messaging || []) {
      // Skip delivery receipts, read receipts, postbacks, and echoes of our
      // own outbound messages - only real inbound messages have `.message`
      // without `is_echo`.
      if (!event.message || event.message.is_echo) continue;
      if (webhookDedup.alreadyProcessed(event.message.mid)) continue;

      const from = event.sender?.id;
      if (!from) continue;

      const text = truncateText(event.message.text || null);
      const media = extractMetaAttachment(event.message);
      if (!(text && text.trim()) && !media) continue;

      handleIncomingMessage({ channel, from, text, media }).catch((err) => {
        console.error(`[webhook] Failed to handle ${channel} message from ${from}:`, err);
      });
    }
  }
}

// A public comment on a Facebook Post/Instagram Media - a completely
// different event from a DM (see handleMetaMessagingPayload above), parsed
// from Meta's `feed` (Facebook) / `comments` (Instagram) webhook change
// fields. Both objects can carry `messaging[]` (DMs) and `changes[]`
// (comments) independently, so this runs alongside, not instead of, the
// messaging handler. See services/commentHandling.js for the actual
// public-vs-private-reply decision.
function handleMetaCommentPayload(body, channel) {
  for (const entry of body.entry || []) {
    for (const change of entry.changes || []) {
      if (channel === 'messenger') {
        if (change.field !== 'feed') continue;
        const value = change.value || {};
        // Facebook's `feed` field also carries post edits, likes, and other
        // activity, not just comments - and comment edits/removals reuse the
        // same shape with a different `verb`. Only a genuinely new comment
        // should ever get a reply.
        if (value.item !== 'comment' || value.verb !== 'add') continue;

        const commentId = value.comment_id;
        const fromId = value.from?.id;
        const text = truncateText(value.message || null);
        if (!commentId) continue;
        if (webhookDedup.alreadyProcessed(`comment:${commentId}`)) continue;

        commentHandling.handleIncomingComment({ channel, commentId, fromId, text }).catch((err) => {
          console.error(`[webhook] Failed to handle Facebook comment ${commentId}:`, err);
        });
      } else {
        if (change.field !== 'comments') continue;
        const value = change.value || {};

        const commentId = value.id;
        const fromId = value.from?.id;
        const text = truncateText(value.text || null);
        if (!commentId) continue;
        if (webhookDedup.alreadyProcessed(`comment:${commentId}`)) continue;

        commentHandling.handleIncomingComment({ channel, commentId, fromId, text }).catch((err) => {
          console.error(`[webhook] Failed to handle Instagram comment ${commentId}:`, err);
        });
      }
    }
  }
}

// Proves an inbound POST genuinely came from Meta (not a spoofed payload
// from anyone who found this public URL) by checking the X-Hub-Signature-256
// header - an HMAC-SHA256 of the raw request body, keyed with the Meta App
// Secret, that only Meta and us can compute. Without this, a forged request
// with a real office's phone_number_id would be indistinguishable from a
// genuine candidate message and would land straight in that office's
// Conversations inbox.
//
// Fails OPEN (processes the request anyway) if META_APP_SECRET isn't set,
// so an existing deployment doesn't silently stop receiving real messages
// the moment this code ships - but this is only as safe as "the attacker
// doesn't know a valid phone_number_id" until the secret is configured, so
// setting META_APP_SECRET in .env is what actually closes this gap.
let warnedMissingSecret = false;
function verifyMetaSignature(req, res, next) {
  const appSecret = process.env.META_APP_SECRET;
  if (!appSecret) {
    if (!warnedMissingSecret) {
      console.warn(
        '[webhook] META_APP_SECRET is not set - inbound webhook requests are NOT being verified as genuinely from Meta. Set META_APP_SECRET in .env (Meta App Dashboard > Settings > Basic > App Secret) to close this gap.'
      );
      warnedMissingSecret = true;
    }
    return next();
  }

  const signatureHeader = req.headers['x-hub-signature-256'];
  if (!signatureHeader || !req.rawBody) {
    console.warn('[webhook] Rejected a POST with no X-Hub-Signature-256 header.');
    return res.status(403).send('Missing signature.');
  }

  const expected = `sha256=${crypto.createHmac('sha256', appSecret).update(req.rawBody).digest('hex')}`;
  const sigBuf = Buffer.from(signatureHeader);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    console.warn('[webhook] Rejected a POST with an invalid X-Hub-Signature-256 - this request did not come from Meta.');
    return res.status(403).send('Invalid signature.');
  }

  next();
}

// POST /api/webhook/whatsapp - shared inbound endpoint for ALL channels
// (WhatsApp's 3 offices, Messenger, and Instagram). Meta tells us which
// product a payload is for via the top-level `object` field, so the same
// URL can be subscribed for all three in the Meta App Dashboard.
router.post('/whatsapp', verifyMetaSignature, (req, res) => {
  // Ack immediately so Meta doesn't retry/timeout while we call Groq/Sheets/Drive.
  res.sendStatus(200);

  const body = req.body || {};

  if (body.object === 'whatsapp_business_account') {
    handleWhatsAppPayload(body);
  } else if (body.object === 'page') {
    handleMetaMessagingPayload(body, 'messenger');
    handleMetaCommentPayload(body, 'messenger');
  } else if (body.object === 'instagram') {
    handleMetaMessagingPayload(body, 'instagram');
    handleMetaCommentPayload(body, 'instagram');
  } else if (body.object) {
    console.warn(`[webhook] Received payload for unhandled object type: ${body.object}`);
  }
});

module.exports = router;
