const metaMessaging = require('./metaMessaging');
const llm = require('./llm');
const messages = require('../conversation/messages');
const { getKnowledge } = require('./companyInfo');
const { getConfig, setConfig } = require('../db');

// A candidate publicly asking to apply/about a job wants private, personal
// back-and-forth (name, phone, CV) - never something to actually resolve in
// a public comment thread, even if part of it happens to be answerable from
// the public knowledge base too. This check always wins over the FAQ
// answerer below.
const APPLY_INTENT_RE = /\b(apply|applying|vacancy|vacancies|hiring|hire me|job|jobs|interested|how (can|do) i join|walk-?in)\b/i;

// A plain compliment/reaction ("nice post!", "🔥🔥🔥", "great team", "love
// this") isn't something the bot should awkwardly answer with a menu or FAQ
// fact - only reply to something that actually reads as a question or an
// apply/HR request. Mirrors the same question-detection idea already used
// for free-form DM text (conversation/flowEngine.js LOOKS_LIKE_QUESTION_RE),
// with Roman Urdu question words included since candidates commonly comment
// in Roman Urdu too.
const LOOKS_LIKE_QUERY_RE = /[?？]|\b(what|where|when|why|how|is there|are there|do you|does|can i|kya|kaise|kitna|kitni|kahan)\b/i;

function looksLikeQuery(text) {
  return LOOKS_LIKE_QUERY_RE.test(text) || APPLY_INTENT_RE.test(text);
}

// Master switch, OFF by default - a human must explicitly turn this on (see
// routes/admin.js PUT /social) after verifying it's safe. Found live: the
// feature replied to its OWN comments in a rapid, escalating loop (~10 public
// replies on a real post before the process happened to crash) because
// Meta's webhook delivers a change event for a comment the Page/IG account
// itself just posted, same as any other comment - and no per-comment dedup
// can ever catch that, since each reply-to-a-reply is a genuinely NEW
// comment with its own unique id, not a redelivery of the same one.
// getConfig JSON.parses whatever's stored - "true"/"false" are both valid
// JSON on their own, so they round-trip back as real booleans regardless of
// whether a string or boolean was originally passed to setConfig. Comparing
// against the boolean (not the string 'true') is what actually matches what
// comes back out.
function isEnabled() {
  return getConfig('comments_auto_reply_enabled', false) === true;
}

// Meta's `feed`/`comments` webhook changes include comments made BY the
// Page/IG account itself (e.g. our own reply from sendCommentReply below) -
// without this guard, the bot would see its own reply as a new comment and
// answer itself. Checked against the stored config id AND the Graph API's
// own live `/me` id (cached once per process) - belt and suspenders, since a
// stale/wrong stored config value is exactly the kind of thing that already
// caused real harm once.
let cachedOwnId = { messenger: null, instagram: null };
async function resolveOwnId(channel) {
  if (cachedOwnId[channel]) return cachedOwnId[channel];
  try {
    const result = await metaMessaging.verifyConnection(channel);
    if (result.ok && result.id) cachedOwnId[channel] = result.id;
  } catch {
    /* fall through - the stored config id below still applies */
  }
  return cachedOwnId[channel];
}

async function isOwnAccount(channel, fromId) {
  if (!fromId) return false;
  const configKey = channel === 'instagram' ? 'instagram_business_account_id' : 'messenger_page_id';
  const configuredId = getConfig(configKey, '');
  if (configuredId && fromId === configuredId) return true;
  const liveId = await resolveOwnId(channel);
  return !!liveId && fromId === liveId;
}

// Hard cap on total automated comment replies within a rolling window,
// independent of the own-account check above - the true root-cause-agnostic
// safety net. If this ever trips, it means something is looping (own-account
// detection failing again in some new way Meta introduces, a misconfigured
// account, etc.) - rather than guess it'll self-correct, it flips the master
// switch back off in the DB (so a restart doesn't quietly resume it) and
// requires a human to look at logs and re-enable deliberately.
const MAX_REPLIES_PER_WINDOW = 5;
const WINDOW_MS = 2 * 60 * 1000;
const recentReplyTimestamps = [];

function circuitBreakerAllows() {
  const now = Date.now();
  while (recentReplyTimestamps.length && now - recentReplyTimestamps[0] > WINDOW_MS) {
    recentReplyTimestamps.shift();
  }
  if (recentReplyTimestamps.length >= MAX_REPLIES_PER_WINDOW) {
    console.error(
      `[commentHandling] CIRCUIT BREAKER TRIPPED: ${MAX_REPLIES_PER_WINDOW}+ automated comment replies within ${WINDOW_MS / 1000}s - ` +
        'disabling comments_auto_reply_enabled until a human re-enables it. This usually means a reply loop (the bot replying to its own replies).'
    );
    setConfig('comments_auto_reply_enabled', false);
    return false;
  }
  recentReplyTimestamps.push(now);
  return true;
}

// Handles one inbound Facebook/Instagram POST COMMENT (as opposed to a DM -
// see routes/webhook.js for where FB `feed`/IG `comments` change events get
// parsed and routed here). Reuses the exact same public knowledge-base
// answerer the DM flow already uses (services/llm.js) - if the comment is a
// plain FAQ answerable from public facts, replies right there in the
// comments; otherwise (or if it looks like an apply/job request) sends a
// private reply instead, which opens a real DM where the full existing bot
// flow (menu, apply, HR escalation) takes over exactly as if they'd messaged
// the Page/IG account directly.
async function handleIncomingComment({ channel, commentId, fromId, text }) {
  if (!isEnabled()) return;
  if (!commentId || !text || !text.trim()) return;
  if (!looksLikeQuery(text)) return; // a plain compliment/reaction - stay silent, don't count it against the circuit breaker either
  if (await isOwnAccount(channel, fromId)) return;
  if (!circuitBreakerAllows()) return;

  const wantsToApply = APPLY_INTENT_RE.test(text);
  let publicAnswer = null;
  if (!wantsToApply) {
    const knowledge = getKnowledge();
    const answer = await llm.answerFromKnowledgeBase(text, knowledge);
    if (answer && answer !== 'NOT_RELEVANT') publicAnswer = answer;
  }

  try {
    if (publicAnswer) {
      await metaMessaging.sendCommentReply(channel, commentId, publicAnswer);
    } else {
      await metaMessaging.sendPrivateReply(channel, commentId, messages.mainMenu(channel));
    }
  } catch (err) {
    console.error(`[commentHandling] Failed to reply to ${channel} comment ${commentId}:`, err.message);
  }
}

module.exports = { handleIncomingComment };
