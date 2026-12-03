const { STAGES, loadOrCreate, save, logMessage } = require('./state');
const { db } = require('../db');
const messages = require('./messages');
const { normalizePakistaniPhone, isValidPakistaniPhone } = require('../utils/phone');
const { containsProfanity } = require('../utils/profanity');
const { isValidEmail, cleanEmailCandidate } = require('../utils/validators');
const {
  nextInterviewDate,
  nextInterviewDayAfter,
  formatInterviewDate,
  formatSheetDateTime,
  resolveRequestedWeekday,
} = require('../utils/dates');
const llm = require('../services/llm');
const { getKnowledge } = require('../services/companyInfo');
const { isRoleOpenAt, openRolesAt } = require('../knowledge/companyKnowledge');
const whatsapp = require('../services/whatsapp');
const metaMessaging = require('../services/metaMessaging');
const googleDrive = require('../services/googleDrive');
const googleSheets = require('../services/googleSheets');
const leadsService = require('../services/leads');
const learning = require('../services/learning');
const mediaStore = require('../services/mediaStore');
const audioTranscode = require('../services/audioTranscode');

const MENU_TRIGGERS = new Set(['menu', 'hi', 'hello', 'hey', 'start', 'salam', 'assalamualaikum', 'assalam o alaikum']);

// A real bug found live: MENU_TRIGGERS.has(key) alone requires an EXACT
// match, so extremely common real variations - "Hi!", "hii!!", "hi 👋",
// "menu." - never matched at all and fell through to the free-form LLM
// answerer instead, where the small-talk handling (see llm.js
// buildSystemPrompt) then replied with a brief acknowledgment INSTEAD of
// ever showing the actual menu - a real regression, since the OLD fallback
// (NOT_RELEVANT -> sorryCannotAnswer + currentMenuText) at least always
// included the real menu. Stripping leading/trailing non-letter characters
// (punctuation, emoji, extra whitespace) before checking fixes this while
// leaving internal spaces intact for multi-word triggers like
// "assalam o alaikum".
function isMenuTrigger(text) {
  const key = normalizedText(text).replace(/^[^a-z]+|[^a-z]+$/gu, '');
  return MENU_TRIGGERS.has(key);
}

// A candidate asking to move their already-scheduled interview (e.g. "I'm
// not available today, can you reschedule the interview on monday") - see
// tryHandleReschedule below. Deliberately narrow phrasing to avoid firing on
// unrelated messages that happen to mention a weekday.
const RESCHEDULE_RE = /\b(reschedule|postpone|not available|can'?t (make|come)|change (the )?interview|move (the )?interview)\b/i;

// A candidate asking, in their own words, how to apply/whether there's a
// vacancy (e.g. "how can I apply for job?") - checked at MAIN_MENU/IDLE
// BEFORE the generic knowledge-base free-form answerer (see routeMessage
// below), so a real request to apply starts the actual apply flow instead of
// getting a generic "apply through our website or email" FAQ-style answer
// that never collects their details at all (a real bug: the LLM/knowledge-
// base answerer has no concept of the bot's own apply flow, so a genuine
// apply question was being deflected instead of acted on). Same regex
// services/commentHandling.js already uses for the equivalent case on public
// comments, kept in sync in wording.
const APPLY_INTENT_RE = /\b(apply|applying|vacancy|vacancies|hiring|hire me|job|jobs|interested|how (can|do) i join|walk-?in)\b/i;

// A real bug found live: "I want to know minimum age to apply" matched
// APPLY_INTENT_RE (it contains "apply") and was treated as a request to
// apply - so the candidate got their interview reminder instead of an
// answer. A message that asks ABOUT something (age, requirements, salary,
// timings...) is a question first: it is answered from the knowledge base
// (or forwarded to HR) and only falls into the apply flow if it is a plain
// "how do I apply" with no other topic.
const INFO_TOPIC_RE =
  /\b(want to know|wanna know|tell me (about|the)|minimum|maximum|age|age limit|requirements?|criteria|eligib\w*|qualifications?|education|degree|matric|intermediate|graduat\w*|experience|documents?|salary|pay|timings?|shift|hours|female|girls?|fresher|student|part[- ]?time|remote|work from home|transport|pick ?(and|&) ?drop|training|probation|bond|uniform|dress)\b/i;

// Distinguishes an actual question/knowledge request from a mistyped field
// value (e.g. a garbled phone number at APPLY_PHONE) - used both to decide
// whether to interrupt APPLY_NAME for a free-form answer, and to keep the
// Learning Center (see services/learning.js) free of noise from validation
// retries that were never really "questions" at all.
const LOOKS_LIKE_QUESTION_RE = /[?？]|^(what|where|when|why|how|is|are|do|does|can|kya|kitni|kitna)\b/i;

// A candidate backing out mid-application (e.g. "I don't want to apply") -
// checked at the very top of collectApplyField, before any stage-specific
// field parsing, so a sentence like this is never mistaken for a literal
// field value (a real bug: APPLY_NAME accepted "I don't want to apply"
// verbatim as the candidate's name and asked for their email next, since
// only actual questions were ever intercepted before that point).
const DECLINE_APPLY_RE =
  /\b(don'?t want to apply|do not want to apply|not interested (in applying|anymore)?|not applying|no longer (want|interested)|cancel (my application|this)|stop applying|nahi apply|apply nahi|nai karna|nahi karna|chor do|forget it|never\s*mind|nevermind)\b/i;

// A candidate expressing frustration/dissatisfaction - genuinely different
// from abusive/profane (see isAbusive) and from a real knowledge-base
// question (see llm.answerFromKnowledgeBase) - checked in tryFreeForm below,
// BEFORE the LLM call, so it gets a professional, empathetic acknowledgment
// instead of the flat "I couldn't understand that" fallback, which reads as
// tone-deaf toward someone who's already annoyed. Deliberately NOT logged to
// the Learning Center either (see tryFreeForm) - this isn't a knowledge gap
// to teach the bot, it's an emotional state to acknowledge.
const FRUSTRATION_RE =
  /\b(no\s*one\s*(is\s*)?(reply|replying|responds|responding)|not\s*(reply|replying|responding)|nobody\s*(reply|replies|responds)|ignored|ignoring\s*me|been\s*waiting\s*(for\s*)?(days|hours|so\s*long|too\s*long)|unprofessional|worst\s*service|useless|waste\s*of\s*time|frustrat|disappointed|complain(t)?|kharab\s*service|bekar|faltu)\b/i;

// A WhatsApp candidate asking for a person in their own words ("connect me
// with HR", "talk to a human", "HR se baat karni hai") - same as picking
// "Connect with HR" from the menu.
const HR_REQUEST_RE =
  /(^\s*(hr|human|agent)\s*[.!?]*$)|\b(connect(ed)? (me )?(with|to) (hr|a human|someone|a person|an agent)|contact (with )?hr|talk (to|with) (hr|a human|someone|a person|an agent|a representative|real person)|speak (to|with) (hr|a human|someone|a person|an agent)|real person|human agent|hr (se|say|sy) baat|insaan (se|say|sy) baat|bande (se|say|sy) baat|hr ko (bulao|connect))\b/i;

// "My name is Ali Khan" / "mera naam Ali Khan hai" / "I am Ali" - the
// wrapper words are not part of the name (a real bug: chats showed "My name
// is Angelica" as the candidate's name).
function cleanName(text) {
  let t = (text || '').trim().replace(/[.!]+$/, '');
  t = t.replace(/^(hi|hello|salam|assalam ?o ?alaikum|aoa)[,!.\s]+/i, '');
  t = t.replace(/^(my (full )?name('s| is)?|name\s*(is|:)|i am|i'm|im|this is|it'?s|mera (pura |poora )?(naam|name)|mera nam)\s*[:\-]?\s*/i, '');
  t = t.replace(/\s+(hai|hy|he|ha|hain|h)$/i, '');
  return t.trim();
}

// Hands a WhatsApp chat to HR: flagged + unread in the inbox, and the bot
// goes silent in it for good (human_takeover) until HR turns the bot back
// on from the Conversations inbox. The ack is the only message the bot sends.
function handoffToHr(conversation) {
  conversation.human_takeover = 1;
  conversation.escalation_pending = 1;
  conversation.unread = 1;
  conversation.data.hrHandoffAt = Date.now();
  return messages.contactHrAck(conversation.office);
}

// A candidate explaining they genuinely can't provide something right now
// (no email, lost their CV, no internet, etc.) rather than just mistyping it
// - ONLY consulted at APPLY_EMAIL/APPLY_CV (see collectApplyField). Per
// explicit instruction, name and phone number stay mandatory with no bypass;
// email and CV must never block scheduling an interview when a candidate
// genuinely can't provide them right now - a CV excuse just means they bring
// a hard copy in person instead.
const EXCUSE_RE =
  /\b(don'?t have|do\s*not\s*have|nahi\s*hai|nai\s*hai|na\s*hai|mere\s*pas\s*nahi|koi\s*nahi|no\s*(cv|resume|email)|can'?t\s*(send|share|attach|provide|access)|cannot\s*(send|share|attach|provide|access)|unable\s*to|abhi\s*nahi|not\s*available\s*right\s*now|no\s*internet|laptop\s*(kharab|nahi)|phone\s*(kharab|issue)|problem\s*(with|sending)|kho\s*gaya|lost\s*(my|it)|nahi\s*bhej|nahi\s*de)\b/i;

// City matching tolerates common abbreviations and short phrases (e.g. "isb",
// "I'm from islamabad") in addition to the exact 1/2/3 menu choice, since
// candidates don't always reply with the literal expected format.
const CITY_KEYWORDS = {
  Faisalabad: ['1', 'faisalabad', 'fsd', 'fbad'],
  Lahore: ['2', 'lahore', 'lhr', 'lhe'],
  Islamabad: ['3', 'islamabad', 'isb', 'isd'],
};

function resolveCity(text) {
  const key = normalizedText(text);
  if (!key) return null;

  for (const [city, aliases] of Object.entries(CITY_KEYWORDS)) {
    if (aliases.includes(key)) return city;
  }
  // Fall back to substring match for natural sentences, e.g. "I live in Islamabad".
  // Single-digit aliases are excluded here to avoid matching stray digits.
  for (const [city, aliases] of Object.entries(CITY_KEYWORDS)) {
    if (aliases.some((alias) => alias.length >= 3 && key.includes(alias))) return city;
  }
  return null;
}

const AFFIRMATIVE_RE = /^(yes|yeah|yep|yup|correct|confirm(ed)?|ok(ay)?|sure|sahi|theek|thik|haan|han|bilkul|sab\s*sahi|all\s*correct|right)\b/i;
const NEGATIVE_RE = /^(no|nah|nope|change|ghalat|galat|wrong|edit)\b/i;

function changeFieldRegex(channel) {
  const fields = channel === 'whatsapp' ? 'role|name|email|city' : 'role|name|phone|email|city';
  return new RegExp(`\\b(${fields})\\b`, 'i');
}

function normalizedText(text) {
  return (text || '').trim().toLowerCase();
}

// `inboundPhoneNumberId` is only ever non-null when a candidate's message
// arrived via a SECONDARY WhatsApp number (see db/index.js
// office_secondary_numbers, services/whatsapp.js getOfficeByPhoneNumberId) -
// resolves the exact { phoneNumberId, accessToken } that every reply in
// that conversation must go back out through, or undefined (meaning "use
// the office's primary number", the behavior every conversation has always
// had) for the overwhelming majority of conversations.
function resolveSendOverride(inboundPhoneNumberId) {
  if (!inboundPhoneNumberId) return undefined;
  const secondary = whatsapp.getSecondaryNumber(inboundPhoneNumberId);
  return secondary ? { phoneNumberId: secondary.phone_number_id, accessToken: secondary.access_token } : undefined;
}

async function isAbusive(text) {
  if (!text) return false;
  if (containsProfanity(text)) return true;
  const { abusive } = await llm.classifyTone(text);
  return abusive;
}

const LOCATION_KEYWORDS = ['location', 'address', 'where is', 'where are', 'kahan', 'kaha', 'maps', 'map link'];

function looksLikeLocationQuestion(text) {
  const q = normalizedText(text);
  return LOCATION_KEYWORDS.some((kw) => q.includes(kw));
}

// A location question gets special handling instead of going through the
// generic LLM/keyword answerer: if a specific city is named (e.g. "isb
// office location"), reply with ONLY that office's address + a real
// clickable Google Maps link; if no city is named, ask which office instead
// of dumping all 3 at once.
function tryLocationQuestion(text, knowledge) {
  if (!looksLikeLocationQuestion(text)) return null;
  const city = resolveCity(text);
  if (city) return { reply: messages.officeLocationDetail(city, knowledge.offices[city]), awaitingCity: false };
  return { reply: messages.askWhichOfficeLocation(), awaitingCity: true };
}

// A candidate asking about their interview result/status ("what's my
// result", "did I pass", "interview ka result kya hua", etc.) - per
// explicit instruction, the bot never guesses at or shares an actual
// result, it just tells them HR will share it shortly and gives them that
// office's direct HR number to follow up sooner if they want. Their office
// is resolved the same way tryLocationQuestion resolves a named city, else
// falls back to whatever they already applied under (data.livingCity) or
// whichever office's WhatsApp/Messenger they're messaging (conversation.office)
// - only when NONE of those are known does it list every office's number.
const RESULT_KEYWORDS = [
  'result', 'selected or not', 'did i pass', 'did i get selected', 'am i selected',
  'interview status', 'application status', 'select hua', 'pass hua', 'shortlist',
];

function looksLikeResultQuestion(text) {
  const q = normalizedText(text);
  return RESULT_KEYWORDS.some((kw) => q.includes(kw));
}

function tryResultQuestion(text, knowledge, conversation) {
  if (!looksLikeResultQuestion(text)) return null;
  const city = resolveCity(text) || conversation?.data?.livingCity || conversation?.office;
  if (city && knowledge.offices[city]) {
    return { reply: messages.interviewResultPending(knowledge.offices[city]) };
  }
  return { reply: messages.interviewResultPendingAnyOffice(knowledge.offices) };
}

// Detects an Aims-related free-form question at any point in the
// conversation (per spec Section 4) and answers it from the knowledge base,
// then nudges the candidate back to whatever they were doing.
//
// When the candidate asks "where's your office?" with no city named (and
// they're not mid-application, i.e. pendingStage is null), the reply asks
// which office - but without also moving conversation.stage to
// GENERAL_INFO_LOCATION here, a follow-up like "isb" has nothing to land on
// and falls through to the generic "couldn't understand" fallback instead of
// resolving to that office. Mid-application (pendingStage set), we deliberately
// do NOT touch the stage so the interrupted apply flow resumes correctly.
// "When is my interview?" / "mera interview kab hai" - answered straight
// from this candidate's own booking, never guessed by the AI (a real bug:
// it told an already-scheduled candidate to "share a convenient date").
const MY_INTERVIEW_RE =
  /\b(my interview|mera interview|meri interview|interview (kab|kb|kis din|ki date|date|time|timing)|when (is|was) (my|the) interview|interview kahan)\b/i;

function candidateLead(conversation) {
  if (!conversation) return null;
  const city = conversation.completed_city || conversation.data?.livingCity;
  const phone = resolveCandidatePhone(conversation);
  if (!city || !phone) return null;
  return leadsService.findLeadByPhoneAndCity(phone, city) || null;
}

function tryMyInterviewQuestion(text, knowledge, conversation) {
  if (!MY_INTERVIEW_RE.test(text || '')) return null;
  const lead = candidateLead(conversation);
  if (!lead?.interview_date) return null; // no booking - let the normal flow handle it
  const city = lead.living_city;
  const vars = messages.candidateVars({
    knowledge,
    city,
    role: lead.job_applied_for,
    name: lead.name,
    dateStr: formatInterviewDate(new Date(lead.interview_date)),
  });
  const passed = lead.interview_date < startOfToday();
  if (passed) return messages.pastInterviewOnFile(lead.name, vars.date, vars.callNumber);
  return `Your Walk-in Interview is scheduled for *${vars.date}*, between ${vars.interviewWindow}, at our ${city} office.

Address: ${vars.address}${vars.locationLine}
HR Contact Number: ${vars.callNumber}

If you need to reschedule, just tell us your preferred day.`;
}

// What the AI answerer is told about THIS candidate and the last few
// messages, so follow-ups ("aur Lahore me?") and questions about their own
// application are understood instead of answered as if out of nowhere.
function buildAnswerContext(conversation) {
  if (!conversation?.contact_id) return null;
  const data = conversation.data || {};
  const lead = candidateLead(conversation);
  const parts = [];
  if (data.name || lead?.name) parts.push(`Name: ${data.name || lead.name}`);
  if (data.jobTitle || lead?.job_applied_for) parts.push(`Position: ${data.jobTitle || lead.job_applied_for}`);
  if (data.livingCity || lead?.living_city) parts.push(`City / office: ${data.livingCity || lead.living_city}`);
  parts.push(`Application submitted: ${conversation.application_completed || lead ? 'yes' : 'not yet'}`);
  if (lead?.interview_date) parts.push(`Walk-in interview date: ${formatInterviewDate(new Date(lead.interview_date))}`);
  if (conversation.office) parts.push(`Messaging the ${conversation.office} office's WhatsApp`);
  const history = db
    .prepare('SELECT direction, message FROM message_logs WHERE phone = ? ORDER BY id DESC LIMIT 9')
    .all(conversation.contact_id)
    .reverse()
    .slice(0, -1) // the last row is the message being answered right now
    .filter((m) => m.message && !m.message.startsWith('/api/media/'));
  return { candidate: parts.join('\n'), history };
}

async function tryFreeForm(text, knowledge, pendingStage, conversation, { escalateUnanswered = false } = {}) {
  if (!text) return { handled: false };

  const myInterview = tryMyInterviewQuestion(text, knowledge, conversation);
  if (myInterview) {
    const nudge = messages.guideBackToField(pendingStage);
    return { handled: true, reply: `${myInterview}\n\n${nudge}` };
  }

  if (FRUSTRATION_RE.test(text)) {
    const nudge = messages.guideBackToField(pendingStage);
    return { handled: true, reply: `${messages.frustrationAck()}\n\n${nudge}` };
  }

  const location = tryLocationQuestion(text, knowledge);
  if (location) {
    if (location.awaitingCity && pendingStage === null && conversation) {
      conversation.stage = STAGES.GENERAL_INFO_LOCATION;
    }
    const nudge = messages.guideBackToField(pendingStage);
    return { handled: true, reply: `${location.reply}\n\n${nudge}` };
  }

  const resultQuestion = tryResultQuestion(text, knowledge, conversation);
  if (resultQuestion) {
    const nudge = messages.guideBackToField(pendingStage);
    return { handled: true, reply: `${resultQuestion.reply}\n\n${nudge}` };
  }

  const answer = await llm.answerFromKnowledgeBase(text, knowledge, {
    allowSmallTalk: pendingStage === null,
    context: buildAnswerContext(conversation),
  });
  if (!answer || answer === 'NOT_RELEVANT') {
    // Only log things that actually look like a question/knowledge request -
    // not every mistyped phone number or stray word that fails a field
    // validation and happens to fall through to here. Surfaced in the Admin
    // Panel's Learning Center so a human can teach the bot the right answer
    // (see services/learning.js for why this stays human-reviewed rather
    // than fully automatic).
    const looksLikeQuestion =
      LOOKS_LIKE_QUESTION_RE.test((text || '').trim()) || (escalateUnanswered && INFO_TOPIC_RE.test(text));
    if (looksLikeQuestion || text.trim().split(/\s+/).length >= 4) {
      learning.logUnanswered({
        channel: conversation?.channel || 'whatsapp',
        contactId: conversation?.contact_id || null,
        question: text,
      });
    }
    // A genuine question the bot can't answer yet must NEVER be treated as the
    // field's answer (that's what used to happen: it failed field validation,
    // burned the retry ladder, and the flow then moved on and booked an
    // interview with the candidate's question still unanswered). Instead: say
    // so honestly, keep the field pending, and flag the chat so HR sees it.
    // Only while a field is pending - that's the case where an unanswered
    // question used to be mistaken for the field's answer. At the main menu a
    // question the bot can't answer keeps the plain "couldn't understand" reply.
    if (looksLikeQuestion && conversation && pendingStage === null && escalateUnanswered) {
      conversation.escalation_pending = 1;
      conversation.unread = 1;
      return { handled: true, reply: messages.questionForwardedToHr(messages.menuFooter()) };
    }
    if (looksLikeQuestion && conversation && pendingStage !== null) {
      conversation.escalation_pending = 1;
      conversation.unread = 1;
      const nudge = messages.guideBackToField(pendingStage);
      return {
        handled: true,
        reply: `Thank you for your question. I've passed it to our team and someone will reply to you shortly. 🙏\n\n${nudge}`,
      };
    }
    return { handled: false };
  }
  const nudge = messages.guideBackToField(pendingStage);
  return { handled: true, reply: `${answer}\n\n${nudge}` };
}

function currentMenuText(conversation) {
  if (conversation.stage === STAGES.GENERAL_INFO_LOCATION) return messages.askWhichOfficeLocation();
  return messages.mainMenu(conversation.channel, conversation.office);
}

// If this phone+city already has an interview_date on file within the
// re-application cooldown (see RESCHEDULE_COOLDOWN_MS), returns the ready-
// to-send reminder message; otherwise returns null so the caller proceeds
// with normal collection. Shared by enterApplyFlow (candidate re-triggers
// "Applying For Job" with every field already filled) and the APPLY_CITY
// stage handler below (candidate freshly re-answers city after being
// re-asked) - both are real places a RETURNING candidate's city becomes
// trustworthy enough to check, per the comments at each call site.
function startOfToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

// This candidate's interview already on file for `city` within the
// re-application cooldown, and whether it is still upcoming (today or later)
// or already passed (they missed it).
function existingInterviewFor(conversation, city) {
  const phone = resolveCandidatePhone(conversation);
  const lead = leadsService.findLeadByPhoneAndCity(phone, city);
  if (lead?.interview_date == null) return null;
  if (Date.now() - lead.interview_date >= RESCHEDULE_COOLDOWN_MS) return null;
  return { lead, upcoming: lead.interview_date >= startOfToday() };
}

function roleFor(conversation, knowledge, city, lead) {
  return conversation.data.jobTitle || lead?.job_applied_for || openRolesAt(knowledge, city)[0]?.title || knowledge.openRoles?.[0]?.title;
}

function existingInterviewMessage(conversation, knowledge, city, existing) {
  const dateStr = formatInterviewDate(new Date(existing.lead.interview_date));
  const name = conversation.data.name || existing.lead.name;
  if (!existing.upcoming) {
    // A past date is never quoted as if still pending (a real glitch) - and
    // the conversation is marked completed so "reschedule to <day>" works.
    conversation.application_completed = true;
    conversation.completed_city = city;
    const office = knowledge.offices[city] || {};
    return messages.pastInterviewOnFile(name, dateStr, office.callNumber || office.whatsapp);
  }
  return messages.alreadyHasRecentInterview({
    knowledge,
    city,
    role: roleFor(conversation, knowledge, city, existing.lead),
    name,
    dateStr,
  });
}

function alreadyHasRecentInterviewReply(conversation, knowledge, city) {
  const existing = existingInterviewFor(conversation, city);
  if (!existing) return null;
  return existingInterviewMessage(conversation, knowledge, city, existing);
}

// Figures out the next missing field and enters (or re-enters) the apply
// flow. If every field is already filled in (candidate already completed an
// application), it does NOT silently re-collect - it surfaces the existing
// application per spec ("recognize the phone number and mention you already
// have one on file"), then only re-asks for city/CV so a genuine second,
// explicit apply attempt can still produce a (possibly different-city) row.
// City still has to be re-asked (cheap - a single digit - and the only way
// to tell a same-city return visit apart from a genuine different-city
// re-application), but once it's freshly re-answered, if THAT city is still
// within the re-application cooldown (see RESCHEDULE_COOLDOWN_MS), the CV
// question is skipped entirely rather than asking for a file that would
// just be discarded a moment later once handleConfirmStage re-detects the
// same cooldown - a real glitch found live (details "already in the chat"
// being asked for again with nothing to actually gain from it).
function enterApplyFlow(conversation, knowledge) {
  const data = conversation.data;

  if (!data.sourceOffice) data.sourceOffice = conversation.office || conversation.channel;

  // Only positions open in at least one office (or, once the city is known,
  // open in THAT city) are offered - see Company Info "Hiring at <city>".
  const openRoles = openRolesAt(knowledge, data.livingCity || null);
  if (!data.jobTitle) {
    if (openRoles.length > 1) return askRoleChoice(conversation, openRoles);
    // Single open role - fold the role name into the same first message
    // rather than making the candidate confirm a role there's no choice about.
    data.jobTitle = openRoles[0]?.title || knowledge.openRoles?.[0]?.title || 'Business Sales Executive';
  }

  if (!data.name) {
    conversation.stage = STAGES.APPLY_NAME;
    return messages.rolesOpenIntro(knowledge);
  }

  // WhatsApp auto-captures the phone number from the webhook payload itself
  // (spec-critical: never ask on WhatsApp). Messenger/Instagram never expose
  // a real phone number, so it has to be collected explicitly there instead.
  if (conversation.channel !== 'whatsapp' && !data.phone) {
    conversation.stage = STAGES.APPLY_PHONE;
    return messages.askPhone();
  }

  if (!data.email) {
    conversation.stage = STAGES.APPLY_EMAIL;
    return messages.askEmail();
  }
  if (!data.livingCity) {
    conversation.stage = STAGES.APPLY_CITY;
    return messages.askCity();
  }
  if (!data.cvLink) {
    // Reached here with a city but no CV in exactly two cases: a genuinely
    // first-time candidate (no existing lead, proceeds normally below), or a
    // RETURNING candidate who just freshly re-answered the city question
    // above (see the reset at the bottom of this function) - only in that
    // second case can data.livingCity actually be trusted as "what they want
    // right now" rather than a stale leftover value, which is why this check
    // sits here and not any earlier (checking before city was re-confirmed
    // would wrongly fire using their OLD city even when they're now applying
    // to a genuinely different one - a real bug found live).
    const reminder = alreadyHasRecentInterviewReply(conversation, knowledge, data.livingCity);
    if (reminder) {
      conversation.stage = STAGES.IDLE;
      return reminder;
    }
    conversation.stage = STAGES.APPLY_CV;
    return messages.askCv(conversation.channel);
  }

  const nudge = messages.alreadyAppliedNudge(conversation.completed_city || data.livingCity);
  data.livingCity = null;
  data.cvLink = null;
  // A real bug: reachedConfirm/cvSkipped left over from the FIRST
  // application sent the re-applicant straight from city to the summary
  // ("CV: Received") without ever asking for a CV for the new application.
  data.reachedConfirm = false;
  data.cvSkipped = false;
  conversation.stage = STAGES.APPLY_CITY;
  return `${nudge}\n\n${messages.askCity()}`;
}

// Asks which position, remembering exactly which list was shown so the
// number the candidate replies with maps to the same position.
function askRoleChoice(conversation, roles) {
  conversation.data.roleChoices = roles.map((r) => r.title);
  conversation.stage = STAGES.APPLY_ROLE;
  return messages.askWhichRole(roles);
}

// After a mid-flow detour (e.g. re-picking the position because the chosen
// one isn't open in their city), continue with whatever is still missing.
function nextMissingStep(conversation, knowledge) {
  const data = conversation.data;
  if (data.reachedConfirm) {
    conversation.stage = STAGES.APPLY_CONFIRM;
    return messages.confirmationSummary(data);
  }
  if (!data.name) {
    conversation.stage = STAGES.APPLY_NAME;
    return messages.askNameForRole(data.jobTitle);
  }
  if (conversation.channel !== 'whatsapp' && !data.phone) {
    conversation.stage = STAGES.APPLY_PHONE;
    return messages.askPhone();
  }
  if (!data.email && !data.emailSkipped) {
    conversation.stage = STAGES.APPLY_EMAIL;
    return messages.askEmail();
  }
  if (!data.livingCity) {
    conversation.stage = STAGES.APPLY_CITY;
    return messages.askCity();
  }
  const reminder = alreadyHasRecentInterviewReply(conversation, knowledge, data.livingCity);
  if (reminder) {
    conversation.stage = STAGES.IDLE;
    return reminder;
  }
  conversation.stage = STAGES.APPLY_CV;
  return messages.askCv(conversation.channel);
}

// The candidate's contactable phone number: on WhatsApp this IS the contact
// ID (auto-captured); on Messenger/Instagram it's whatever they typed in
// the APPLY_PHONE step, since those channels never expose a real number.
function resolveCandidatePhone(conversation) {
  return conversation.channel === 'whatsapp' ? conversation.contact_id : conversation.data.phone;
}

async function finalizeApplication(conversation, knowledge, city, cvLink, interviewDateObj) {
  const data = conversation.data;
  data.livingCity = city;
  data.cvLink = cvLink || null;

  // Surfaces the email/CV excuse bypass (see EXCUSE_RE) to HR directly in
  // the Sheet/dashboard notes column - without this, a blank email or
  // missing CV link would otherwise look identical to an unexplained gap or
  // a Drive upload failure.
  const skipNotes = [];
  if (data.emailSkipped) skipNotes.push('Candidate could not provide an email.');
  if (data.cvSkipped) skipNotes.push('Candidate will bring a hard copy of their CV to the interview.');

  const interviewDate = interviewDateObj ? interviewDateObj.getTime() : null;
  const lead = {
    dateTime: formatSheetDateTime(),
    name: data.name,
    phone: resolveCandidatePhone(conversation),
    email: data.email,
    cvLink: data.cvLink,
    livingCity: city,
    jobAppliedFor: data.jobTitle || knowledge.openRoles[0]?.title || 'Business Sales Executive',
    sourceOffice: data.sourceOffice || conversation.office || conversation.channel,
    channel: conversation.channel,
    notes: skipNotes.join(' '),
    interviewDate,
  };

  // Reserve this candidate's slot in the LOCAL database FIRST, synchronously,
  // with NO await between resolveNextAvailableInterviewDate's count-check
  // (see MAX_INTERVIEWS_PER_OFFICE_PER_DAY above) and this write. This is a
  // real fix for a real bug: the Google Sheets call below is a slow network
  // round trip, and while it's in flight, other candidates' messages get
  // processed concurrently by the event loop - each doing their OWN count
  // check against the local DB, which previously hadn't been updated yet
  // because this write only happened AFTER that Sheets call. A burst of
  // simultaneous applicants (e.g. from an ad campaign) could all pass the
  // check before any of them had written their row, overbooking one day (a
  // real 130-on-one-day / 50-on-another split was observed against the
  // 80/day cap). Writing here, before any async I/O, closes that window -
  // Node's single-threaded event loop guarantees nothing else can run
  // between resolveNextAvailableInterviewDate's read and this write, so the
  // very next candidate's count check always sees this reservation already
  // counted.
  leadsService.upsertLocalLead({ ...lead, channel: conversation.channel, interviewDate });

  try {
    const result = await googleSheets.upsertLeadRow(city, lead);
    leadsService.upsertLocalLead({ ...lead, channel: conversation.channel, sheetRowNumber: result.rowNumber, interviewDate });
  } catch (err) {
    console.error('[flowEngine] Failed to sync lead to Google Sheets:', err.message);
    const failureNote = [`Sheet sync failed: ${err.message}`, ...skipNotes].join(' ');
    leadsService.upsertLocalLead({ ...lead, channel: conversation.channel, notes: failureNote, interviewDate });
  }

  conversation.application_completed = true;
  conversation.completed_city = city;
  conversation.stage = STAGES.IDLE;

  return messages.applicationConfirmation({
    knowledge,
    city,
    role: lead.jobAppliedFor,
    name: data.name,
    channel: conversation.channel,
  });
}

// After a couple of failed attempts at the same pending field, stop
// mechanically repeating the identical prompt and reframe it around the
// actual goal instead ("I just need X so I can schedule your interview").
// After a THIRD failed attempt on the same field the bot stops asking
// altogether - a real complaint: candidates phrasing things differently got
// the same question over and over. handleIncomingMessage sees
// needsHrHandoff and hands the chat to a person instead.
const MAX_FIELD_RETRIES = 3;

function bumpRetry(data, stage, fallbackMessage) {
  data.retryCounts = data.retryCounts || {};
  data.retryCounts[stage] = (data.retryCounts[stage] || 0) + 1;
  if (data.retryCounts[stage] >= MAX_FIELD_RETRIES) {
    data.needsHrHandoff = true;
    data.retryCounts[stage] = 0;
    return null;
  }
  if (data.retryCounts[stage] >= 2) return messages.askForPendingFieldFirmly(stage);
  return fallbackMessage();
}

// Applies what interpretReply understood that isn't a field value: wants HR,
// wants the menu, or is backing out. Returns a reply, or null to carry on.
function applyGeneralIntent(conversation, intent) {
  if (!intent) return null;
  if (intent.intent === 'hr' && conversation.channel === 'whatsapp') return handoffToHr(conversation);
  if (intent.intent === 'menu') {
    conversation.stage = STAGES.MAIN_MENU;
    return messages.mainMenu(conversation.channel, conversation.office);
  }
  if (intent.intent === 'decline') {
    const data = conversation.data;
    conversation.data = { profileUsername: data.profileUsername, sourceOffice: data.sourceOffice };
    conversation.stage = STAGES.MAIN_MENU;
    return `${messages.declinedApplyAck()}\n\n${messages.mainMenu(conversation.channel, conversation.office)}`;
  }
  return null;
}

function resetRetry(data, stage) {
  if (data.retryCounts) data.retryCounts[stage] = 0;
}

async function collectApplyField(conversation, knowledge, { text, media }) {
  const stage = conversation.stage;
  const data = conversation.data;

  // Checked before any stage-specific field parsing below, at every apply
  // stage - a candidate backing out mid-application must never be swallowed
  // as a literal field value (see DECLINE_APPLY_RE above for the real bug
  // this fixes). Keeps the channel-derived bookkeeping (profileUsername,
  // sourceOffice) but drops everything actually collected so far, since
  // they're explicitly no longer applying.
  if (DECLINE_APPLY_RE.test(text || '')) {
    conversation.data = { profileUsername: data.profileUsername, sourceOffice: data.sourceOffice };
    conversation.stage = STAGES.MAIN_MENU;
    return `${messages.declinedApplyAck()}\n\n${messages.mainMenu(conversation.channel, conversation.office)}`;
  }

  // If the candidate already reached confirmation once, we're re-collecting
  // a single field they asked to correct from that step - go straight back
  // to confirmation instead of re-walking the rest of the forward sequence
  // (which would otherwise re-ask city/CV unnecessarily). Deliberately a
  // dedicated flag rather than `!!data.cvLink` - cvLink can legitimately be
  // null even after reaching confirmation (a genuine "bring it in hard copy"
  // excuse, or a Drive upload failure), so it can't be trusted as a proxy.
  const isEditingAfterConfirm = !!data.reachedConfirm;

  if (stage === STAGES.APPLY_ROLE) {
    // The exact list that was shown (see askRoleChoice) - falls back to the
    // current open positions for conversations started before this existed.
    const shown = Array.isArray(data.roleChoices) && data.roleChoices.length
      ? data.roleChoices
      : openRolesAt(knowledge, data.livingCity || null).map((r) => r.title);
    const key = normalizedText(text);
    let picked = null;
    const idx = /^\d+$/.test(key) ? parseInt(key, 10) - 1 : -1;
    if (shown[idx]) picked = shown[idx];
    if (!picked) picked = shown.find((t) => t.toLowerCase() === key) || null;
    if (picked) {
      data.jobTitle = picked;
      data.roleChoices = null;
      resetRetry(data, stage);
      if (isEditingAfterConfirm) {
        conversation.stage = STAGES.APPLY_CONFIRM;
        return messages.confirmationSummary(data);
      }
      if (data.name) return nextMissingStep(conversation, knowledge);
      conversation.stage = STAGES.APPLY_NAME;
      return messages.askNameForRole(data.jobTitle);
    }
    // At this step the candidate may also answer with a different city
    // (offered by roleNotOpenInCity) - re-run the city step for it.
    if (data.livingCity && !/^\d+$/.test(key) && resolveCity(text) && resolveCity(text) !== data.livingCity) {
      conversation.stage = STAGES.APPLY_CITY;
      return collectApplyField(conversation, knowledge, { text, media });
    }
    const intent = await llm.interpretReply(stage, text, { choices: shown });
    if (intent?.intent === 'answer' && shown.includes(intent.value)) {
      return collectApplyField(conversation, knowledge, { text: intent.value, media });
    }
    const general = applyGeneralIntent(conversation, intent);
    if (general) return general;
    const ff = await tryFreeForm(text, knowledge, stage, conversation);
    if (ff.handled) return ff.reply;
    return bumpRetry(data, stage, messages.invalidRole);
  }

  if (stage === STAGES.APPLY_NAME) {
    const looksLikeQuestion = LOOKS_LIKE_QUESTION_RE.test((text || '').trim());
    if (looksLikeQuestion) {
      const ff = await tryFreeForm(text, knowledge, stage, conversation);
      if (ff.handled) return ff.reply;
    }
    if (!text || !text.trim()) return messages.rolesOpenIntro(knowledge);
    // A bare number (e.g. a tap on an old menu, or "1") is never a name.
    if (/^[\d\s.+-]+$/.test(text.trim())) return bumpRetry(data, stage, () => 'Please type your full name (e.g. Ali Khan).');
    let name = cleanName(text);
    // A long sentence is rarely just a name ("I want to apply but first tell
    // me...") - let the interpreter pull out the name or the real intent.
    if (!name || name.split(/\s+/).length > 4 || /\d/.test(name)) {
      const intent = await llm.interpretReply(stage, text);
      const general = applyGeneralIntent(conversation, intent);
      if (general) return general;
      if (intent?.intent === 'answer' && intent.value && !/\d/.test(intent.value)) {
        name = intent.value;
      } else if (intent && intent.intent !== 'answer') {
        const ff = await tryFreeForm(text, knowledge, stage, conversation);
        if (ff.handled) return ff.reply;
        return bumpRetry(data, stage, () => 'Please type just your full name (e.g. Ali Khan).');
      }
    }
    data.name = (name || text.trim()).slice(0, 100);
    resetRetry(data, stage);
    if (isEditingAfterConfirm) {
      conversation.stage = STAGES.APPLY_CONFIRM;
      return messages.confirmationSummary(data);
    }
    if (conversation.channel !== 'whatsapp' && !data.phone) {
      conversation.stage = STAGES.APPLY_PHONE;
      return messages.askPhone();
    }
    conversation.stage = STAGES.APPLY_EMAIL;
    return messages.askEmail();
  }

  if (stage === STAGES.APPLY_PHONE) {
    if (text && isValidPakistaniPhone(text)) {
      data.phone = normalizePakistaniPhone(text);
      resetRetry(data, stage);
      if (isEditingAfterConfirm) {
        conversation.stage = STAGES.APPLY_CONFIRM;
        return messages.confirmationSummary(data);
      }
      conversation.stage = STAGES.APPLY_EMAIL;
      return messages.askEmail();
    }
    const ff = await tryFreeForm(text, knowledge, stage, conversation);
    if (ff.handled) return ff.reply;
    return bumpRetry(data, stage, messages.invalidPhone);
  }

  if (stage === STAGES.APPLY_EMAIL) {
    // Strip a stray leading "@" before validating - candidates commonly
    // paste their address like a social handle (e.g. "@name@gmail.com"),
    // and that shouldn't cost them a retry when the fix is obvious.
    const cleanedEmail = cleanEmailCandidate(text);
    if (cleanedEmail && isValidEmail(cleanedEmail)) {
      data.email = cleanedEmail;
      data.emailSkipped = false;
      resetRetry(data, stage);
      if (isEditingAfterConfirm) {
        conversation.stage = STAGES.APPLY_CONFIRM;
        return messages.confirmationSummary(data);
      }
      conversation.stage = STAGES.APPLY_CITY;
      return messages.askCity();
    }
    const ff = await tryFreeForm(text, knowledge, stage, conversation);
    if (ff.handled) return ff.reply;

    // An explicit excuse skips the retry ladder entirely; otherwise, after
    // two failed attempts (the same threshold askForPendingFieldFirmly
    // already uses), stop asking and move on rather than getting the
    // candidate stuck in a loop over an email address they can't provide.
    const priorRetries = (data.retryCounts && data.retryCounts[stage]) || 0;
    if (EXCUSE_RE.test(text || '') || priorRetries >= 2) {
      data.email = null;
      data.emailSkipped = true;
      resetRetry(data, stage);
      if (isEditingAfterConfirm) {
        conversation.stage = STAGES.APPLY_CONFIRM;
        return messages.confirmationSummary(data);
      }
      conversation.stage = STAGES.APPLY_CITY;
      return `${messages.emailSkippedNudge()}\n\n${messages.askCity()}`;
    }

    if (text && text.trim().startsWith('@')) {
      return bumpRetry(data, stage, messages.invalidEmailStrayAt);
    }
    return bumpRetry(data, stage, messages.invalidEmail);
  }

  if (stage === STAGES.APPLY_CITY) {
    const city = resolveCity(text);
    if (city) {
      data.livingCity = city;
      resetRetry(data, stage);
      // The position they picked may not be open in this city (Company Info
      // "Hiring at <city>" off) - offer what IS open there instead of
      // booking an interview for a job that city isn't hiring for.
      if (data.jobTitle && !isRoleOpenAt(knowledge, city, data.jobTitle)) {
        const rolesThere = openRolesAt(knowledge, city);
        if (!rolesThere.length) {
          data.livingCity = null;
          return messages.cityNotHiring(city);
        }
        const roleWas = data.jobTitle;
        data.jobTitle = null;
        conversation.data.roleChoices = rolesThere.map((r) => r.title);
        conversation.stage = STAGES.APPLY_ROLE;
        return messages.roleNotOpenInCity(roleWas, city, rolesThere);
      }
      // Checked BEFORE the isEditingAfterConfirm branch below (not just in
      // the fresh-collection path) because reachedConfirm, once set on a
      // completed application, is never cleared - a candidate messaging
      // again on the SAME day (conversation.data never reset - contrast
      // with the 2+ day inactivity reset, see checklist #6) hits THIS
      // branch every time they re-answer city, not the fresh-collection one
      // below. A returning candidate still within the cooldown for the city
      // they just picked has nothing left to collect - skip straight to the
      // reminder rather than the confirm-summary/CV question, which would
      // just be discarded a moment later anyway (a real glitch found live).
      const reminder = alreadyHasRecentInterviewReply(conversation, knowledge, city);
      if (reminder) {
        conversation.stage = STAGES.IDLE;
        return reminder;
      }
      if (isEditingAfterConfirm) {
        conversation.stage = STAGES.APPLY_CONFIRM;
        return messages.confirmationSummary(data);
      }
      conversation.stage = STAGES.APPLY_CV;
      return messages.askCv(conversation.channel);
    }
    const intent = await llm.interpretReply(stage, text);
    if (intent?.intent === 'answer' && ['Faisalabad', 'Lahore', 'Islamabad'].includes(intent.value)) {
      return collectApplyField(conversation, knowledge, { text: intent.value, media });
    }
    const general = applyGeneralIntent(conversation, intent);
    if (general) return general;
    if (intent?.intent === 'other_city') {
      return bumpRetry(
        data,
        stage,
        () => `We don't have an office in ${intent.value || 'that city'} yet - our offices are in Faisalabad, Lahore and Islamabad. Which one would be most convenient for you to come to? (1. Faisalabad 2. Lahore 3. Islamabad)`
      );
    }
    const ff = await tryFreeForm(text, knowledge, stage, conversation);
    if (ff.handled) return ff.reply;
    return bumpRetry(data, stage, messages.invalidCity);
  }

  if (stage === STAGES.APPLY_CV) {
    if (media && (media.type === 'document' || media.type === 'image')) {
      let cvLink = null;
      try {
        // WhatsApp media needs Meta's two-step media-ID resolve; Messenger/
        // Instagram attachments already carry a direct download URL.
        const downloaded =
          conversation.channel === 'whatsapp'
            ? await whatsapp.downloadMedia(conversation.office, media.id, resolveSendOverride(conversation.inbound_phone_number_id))
            : await metaMessaging.downloadAttachment(media.url);

        const candidatePhone = resolveCandidatePhone(conversation) || conversation.contact_id;
        const filename = media.filename || `CV_${String(candidatePhone).replace(/\D/g, '')}_${Date.now()}`;
        // File under the office matching the candidate's SELECTED LIVING
        // CITY, not necessarily the number/channel they messaged - each
        // office can have its own Drive folder (falls back to shared if unset).
        const targetOffice = whatsapp.getOfficeByCity(data.livingCity);
        const uploaded = await googleDrive.uploadCv({
          buffer: downloaded.buffer,
          mimeType: downloaded.mimeType,
          filename,
          folderId: targetOffice?.drive_folder_id || null,
        });
        cvLink = uploaded.link;
      } catch (err) {
        console.error('[flowEngine] CV upload failed after retries:', err.message);
        cvLink = null; // Sheet will show "CV Not Available - Retry Needed" per spec.
      }
      data.cvLink = cvLink;
      data.cvSkipped = false;
      resetRetry(data, stage);
      data.reachedConfirm = true;
      conversation.stage = STAGES.APPLY_CONFIRM;
      return messages.confirmationSummary(data);
    }

    const ff = await tryFreeForm(text, knowledge, stage, conversation);
    if (ff.handled) return ff.reply;

    // Same reasoning as APPLY_EMAIL above: an explicit excuse (or two failed
    // attempts) moves on without the CV rather than getting the candidate
    // stuck - they bring a hard copy to the interview instead. Interview
    // scheduling must never be blocked on this.
    const priorRetries = (data.retryCounts && data.retryCounts[stage]) || 0;
    if (EXCUSE_RE.test(text || '') || priorRetries >= 2) {
      data.cvLink = null;
      data.cvSkipped = true;
      resetRetry(data, stage);
      data.reachedConfirm = true;
      conversation.stage = STAGES.APPLY_CONFIRM;
      return `${messages.cvHardCopyNudge()}\n\n${messages.confirmationSummary(data)}`;
    }

    return bumpRetry(data, stage, messages.invalidCv);
  }

  if (stage === STAGES.APPLY_CONFIRM) {
    return handleConfirmStage(conversation, knowledge, text);
  }

  return messages.mainMenu(conversation.channel, conversation.office);
}

// Per explicit instruction: caps walk-in interviews at 80/day for any one
// office, so a single day never silently piles up past a manageable number -
// anyone past the cap is automatically scheduled for the next available day
// instead. Rolls forward day-by-day (skipping Sunday, same rule
// nextInterviewDate itself applies for the very first day) until it finds
// one under the cap. The 60-day iteration limit is just a safety net against
// a pathological state (e.g. the cap misconfigured to 0) looping forever -
// it books the 60th day outright rather than hanging.
const MAX_INTERVIEWS_PER_OFFICE_PER_DAY = 80;

// Per explicit instruction: a candidate who re-applies to the SAME city
// within 20 days of an interview_date already on file for them there does
// NOT get booked into a fresh slot - they're reminded of the existing one
// instead (see handleConfirmStage below). Once 20+ days have passed since
// that date (whether it's already happened or is still upcoming), a fresh
// application resumes normal scheduling via resolveNextAvailableInterviewDate.
// (Originally 10 days, widened to 20 per explicit instruction.)
const RESCHEDULE_COOLDOWN_MS = 20 * 24 * 60 * 60 * 1000;

function resolveNextAvailableInterviewDate(city) {
  let date = nextInterviewDate(new Date());
  for (let i = 0; i < 60; i++) {
    if (leadsService.countInterviewsOnDate(city, date.getTime()) < MAX_INTERVIEWS_PER_OFFICE_PER_DAY) {
      return date;
    }
    date = nextInterviewDayAfter(date);
  }
  return date;
}

// Lets the candidate confirm their collected details, or name a specific
// field ("name"/"phone"/"email"/"city") to redo before the application is
// actually written to the Sheet/Drive. Only on confirmation do we finalize
// AND send the interview invite, using the exact name captured for THIS
// conversation (never mixed up with another candidate's).
async function handleConfirmStage(conversation, knowledge, text) {
  const data = conversation.data;
  const key = normalizedText(text);
  const fieldMatch = key.match(changeFieldRegex(conversation.channel));

  // "correct my email" / "ok but change city" start with an affirmative word
  // but are edit requests - a real bug finalized those with the old details.
  // Only a reply that names no field and has no "change/wrong/but" counts.
  const wantsEdit = !!fieldMatch || /\b(change|wrong|galat|ghalat|edit|update|but|lekin|magar|not)\b/i.test(key);
  if (AFFIRMATIVE_RE.test(key) && !wantsEdit) {
    const existing = existingInterviewFor(conversation, data.livingCity);
    const keepExisting = existing?.upcoming;
    const interviewDateObj = keepExisting
      ? new Date(existing.lead.interview_date)
      : resolveNextAvailableInterviewDate(data.livingCity);
    const confirmMsg = await finalizeApplication(conversation, knowledge, data.livingCity, data.cvLink, interviewDateObj);
    // Everything below is rendered from the admin-editable templates
    // (Message Templates) + current Company Info for this office/position.
    const ctx = {
      knowledge,
      city: data.livingCity,
      role: data.jobTitle || openRolesAt(knowledge, data.livingCity)[0]?.title,
      name: data.name,
      dateStr: formatInterviewDate(interviewDateObj),
    };
    const followUp = keepExisting ? messages.alreadyHasRecentInterview(ctx) : messages.interviewInvite(ctx);
    return `${confirmMsg}\n\n${followUp}`;
  }

  if (fieldMatch) {
    const field = fieldMatch[1];
    if (field === 'role') {
      data.jobTitle = null;
      return askRoleChoice(conversation, openRolesAt(knowledge, data.livingCity || null));
    }
    if (field === 'name') {
      data.name = null;
      conversation.stage = STAGES.APPLY_NAME;
      return messages.reAskName();
    }
    if (field === 'phone') {
      data.phone = null;
      conversation.stage = STAGES.APPLY_PHONE;
      return messages.reAskPhone();
    }
    if (field === 'email') {
      data.email = null;
      conversation.stage = STAGES.APPLY_EMAIL;
      return messages.reAskEmail();
    }
    data.livingCity = null;
    conversation.stage = STAGES.APPLY_CITY;
    return messages.reAskCity();
  }

  if (NEGATIVE_RE.test(key) || (AFFIRMATIVE_RE.test(key) && wantsEdit)) {
    return messages.askWhichFieldToChange(conversation.channel !== 'whatsapp');
  }

  // Free wording ("jee bilkul theek hai", "email ghalat likha hai") the
  // rules above didn't catch - understood instead of re-sending the summary.
  const intent = await llm.interpretReply(STAGES.APPLY_CONFIRM, text);
  if (intent?.intent === 'confirm') return handleConfirmStage(conversation, knowledge, 'yes');
  if (intent?.intent === 'change') {
    const allowed = conversation.channel === 'whatsapp' ? ['role', 'name', 'email', 'city'] : ['role', 'name', 'phone', 'email', 'city'];
    if (allowed.includes(intent.field)) return handleConfirmStage(conversation, knowledge, intent.field);
    return messages.askWhichFieldToChange(conversation.channel !== 'whatsapp');
  }
  const general = applyGeneralIntent(conversation, intent);
  if (general) return general;

  const ff = await tryFreeForm(text, knowledge, STAGES.APPLY_CONFIRM, conversation);
  if (ff.handled) return ff.reply;

  return bumpRetry(data, STAGES.APPLY_CONFIRM, () => messages.confirmationSummary(data));
}

// A candidate who already has an interview scheduled asking to move it to a
// named day (e.g. "reschedule the interview on monday") gets the exact same
// invite template resent with the new day, instead of the generic "couldn't
// understand" fallback - and the new date is persisted so the Scheduled
// Interviews dashboard reflects it too. Returns null (falls through to
// normal handling) if this doesn't look like a reschedule request, if no
// day was named, or if the candidate never actually completed an
// application in the first place.
async function tryHandleReschedule(conversation, knowledge, text) {
  if (!conversation.application_completed || !conversation.completed_city) return null;
  if (!RESCHEDULE_RE.test(text || '')) return null;

  const resolved = resolveRequestedWeekday(text, new Date());
  if (!resolved) return null;
  if (resolved.isSunday) return messages.rescheduleSundayClosed();
  if (resolved.isFirstSaturdayHoliday) return messages.rescheduleFirstSaturdayClosed();

  const city = conversation.completed_city;
  const phone = resolveCandidatePhone(conversation);
  const lead = leadsService.findLeadByPhoneAndCity(phone, city);
  // HR may have deleted the lead - never confirm a reschedule that changed nothing.
  if (!lead) return messages.rescheduleNoApplication();

  // Same 80/day cap as new bookings - roll forward to the next open day if
  // the requested one is already full. The count check and the local DB
  // write below run with no await in between, so concurrent requests can't
  // both squeeze into the last slot.
  let date = resolved.date;
  for (let i = 0; i < 60 && leadsService.countInterviewsOnDate(city, date.getTime()) >= MAX_INTERVIEWS_PER_OFFICE_PER_DAY; i++) {
    date = nextInterviewDayAfter(date);
  }
  const rolledForward = date.getTime() !== resolved.date.getTime();
  await leadsService.updateInterviewDate(phone, city, date.getTime());

  const ctx = {
    knowledge,
    city,
    role: roleFor(conversation, knowledge, city, lead),
    name: conversation.data.name || lead.name,
    dateStr: formatInterviewDate(date),
  };
  const confirmed = messages.rescheduleConfirmed(ctx);
  return rolledForward
    ? `${messages.rescheduleDayFull(formatInterviewDate(resolved.date), ctx.dateStr)}\n\n${confirmed}`
    : confirmed;
}

async function routeMessage(conversation, knowledge, { text, media }) {
  const key = normalizedText(text);
  const isApplyStage = [
    STAGES.APPLY_ROLE,
    STAGES.APPLY_NAME,
    STAGES.APPLY_PHONE,
    STAGES.APPLY_EMAIL,
    STAGES.APPLY_CITY,
    STAGES.APPLY_CV,
    STAGES.APPLY_CONFIRM,
  ].includes(conversation.stage);

  // "Connect with HR" (WhatsApp only, per explicit instruction): the menu
  // option / list tap, or asking for a person in their own words - works at
  // any stage, even mid-application.
  if (conversation.channel === 'whatsapp' && (key === 'connect with hr' || HR_REQUEST_RE.test(text || ''))) {
    return handoffToHr(conversation);
  }

  // "menu"/"hi" always works - the bot itself tells candidates to reply
  // "menu", and mid-application it used to be swallowed as their name/city.
  // Details collected so far are kept, so picking "1" again resumes.
  if (isMenuTrigger(text)) {
    conversation.stage = STAGES.MAIN_MENU;
    return messages.mainMenu(conversation.channel, conversation.office);
  }

  if (isApplyStage) {
    return collectApplyField(conversation, knowledge, { text, media });
  }

  if (conversation.stage === STAGES.GENERAL_INFO_LOCATION) {
    const city = resolveCity(text);
    if (city) {
      conversation.stage = STAGES.IDLE;
      return `${messages.officeLocationDetail(city, knowledge.offices[city])}\n\n${messages.menuFooter()}`;
    }
    const ff = await tryFreeForm(text, knowledge, null, conversation);
    if (ff.handled) return ff.reply;
    return messages.askWhichOfficeLocation();
  }

  // MAIN_MENU or IDLE (post-application free chat) - the one flat menu
  // covers roles, locations, timings, salary, and contacting HR directly;
  // the separate General Information sub-menu was removed per explicit
  // instruction (its 3 options are merged into this same top-level menu).
  if (key === '1') return enterApplyFlow(conversation, knowledge);
  if (key === '2') {
    conversation.stage = STAGES.GENERAL_INFO_LOCATION;
    return messages.askWhichOfficeLocation();
  }
  if (key === '3') return messages.officeTimings(knowledge);
  if (key === '4') return messages.basicSalaryAnswer(knowledge);
  // "5" = Connect with HR - WhatsApp only (Facebook/Instagram menus have
  // just 4 options). The chat is flagged unread for HR and the bot never
  // replies in it again until HR turns it back on.
  if (key === '5' && conversation.channel === 'whatsapp') return handoffToHr(conversation);

  const reschedule = await tryHandleReschedule(conversation, knowledge, text);
  if (reschedule) return reschedule;

  // A genuine apply request phrased as free text ("how can I apply for
  // job?", "I'm interested", "any vacancies?") must start the real apply
  // flow, exactly like typing "1" - checked before tryFreeForm below so the
  // generic knowledge-base answerer never gets a chance to deflect it with a
  // generic "apply through our website/email" style answer instead of
  // actually collecting their details (see APPLY_INTENT_RE above).
  if (APPLY_INTENT_RE.test(text || '')) {
    // "minimum age to apply?" / "salary for this job?" - a question about
    // applying, not a request to apply: answer it (or forward it to HR).
    if (INFO_TOPIC_RE.test(text)) {
      const answered = await tryFreeForm(text, knowledge, null, conversation, { escalateUnanswered: true });
      if (answered.handled) return answered.reply;
    }
    return enterApplyFlow(conversation, knowledge);
  }

  // A scheduled/applied candidate's real question the bot can't answer goes
  // to HR (flagged in the inbox) instead of "I couldn't understand that".
  const ff = await tryFreeForm(text, knowledge, null, conversation, {
    escalateUnanswered: !!conversation.application_completed,
  });
  if (ff.handled) return ff.reply;
  return `${messages.sorryCannotAnswer()}\n\n${currentMenuText(conversation)}`;
}

// Converts the (unchanged, plain-text) `reply` into a WhatsApp interactive
// button/list payload where one applies - purely a WhatsApp presentation
// layer, decided from `conversation.stage` (what's being asked NEXT, after
// routeMessage already ran) plus a stable substring unique to that menu's
// wording, so it never touches or depends on any routing/flow logic. If
// nothing matches, returns null and the caller sends `reply` as plain text
// exactly as before - Messenger/Instagram are entirely unaffected since this
// is only ever called for channel === 'whatsapp'.
//
// Example - the city question: askCity()/reAskCity() both end with
// "Which city do you currently live in?" while stage is APPLY_CITY, so this
// swaps the numbered "1. Faisalabad / 2. Lahore / 3. Islamabad" text for 3
// tappable reply buttons carrying ids city_faisalabad/city_lahore/
// city_islamabad. webhook.js's resolveInteractiveText() maps a tap on one of
// those back to the literal city name string, which flows into the exact
// same resolveCity() that already understands "Faisalabad"/"1"/"fsd" typed
// by hand - so tapping and typing are handled identically downstream.
function buildWhatsAppInteractive(conversation, knowledge, reply) {
  const stage = conversation.stage;
  // Trailing "Reply with X/Y/Z." instruction line is redundant once buttons
  // are shown - stripped only where every source text ends with one on its
  // own line; left alone everywhere else (safer than guessing).
  const withoutInstruction = reply.replace(/\n+Reply[^\n]*$/i, '').trimEnd();

  // 5 flat options now (roles/locations/timings/salary/contact HR) exceeds
  // WhatsApp's hard 3-button limit for "reply buttons", so this uses an
  // interactive LIST instead (same shape the old, now-removed General
  // Information sub-menu used to use) - up to 10 rows supported.
  // Detected by the option list itself (built by code), not the greeting
  // wording - the greeting is editable in Message Templates.
  if (stage === STAGES.MAIN_MENU && reply.includes('1️⃣ Applying For Job') && reply.includes('5️⃣ Connect with HR')) {
    return {
      list: {
        body: withoutInstruction,
        buttonLabel: 'Choose an option',
        sections: [
          {
            rows: [
              { id: 'menu_roles', title: 'Applying For Job' },
              { id: 'menu_locations', title: 'Office Locations' },
              { id: 'menu_timings', title: 'Office Timings' },
              { id: 'menu_salary', title: 'Basic Salary' },
              { id: 'menu_hr', title: 'Connect with HR' },
            ],
          },
        ],
      },
    };
  }

  if (stage === STAGES.APPLY_CITY && /which city do you currently live in\?/i.test(reply)) {
    return {
      buttons: {
        body: withoutInstruction,
        buttons: [
          { id: 'city_faisalabad', title: 'Faisalabad' },
          { id: 'city_lahore', title: 'Lahore' },
          { id: 'city_islamabad', title: 'Islamabad' },
        ],
      },
    };
  }

  if (stage === STAGES.GENERAL_INFO_LOCATION && reply.includes("Which office's location would you like?")) {
    return {
      buttons: {
        body: withoutInstruction,
        buttons: [
          { id: 'loc_faisalabad', title: 'Faisalabad' },
          { id: 'loc_lahore', title: 'Lahore' },
          { id: 'loc_islamabad', title: 'Islamabad' },
        ],
      },
    };
  }

  if (stage === STAGES.APPLY_ROLE && (reply.includes('hiring for multiple roles') || reply.includes('Positions currently open in'))) {
    const titles = conversation.data.roleChoices || openRolesAt(knowledge, conversation.data.livingCity || null).map((r) => r.title);
    return {
      list: {
        body: withoutInstruction,
        buttonLabel: 'Choose a role',
        sections: [
          {
            // WhatsApp caps a list row title at 24 characters.
            rows: titles.slice(0, 10).map((t, i) => ({ id: `role_${i + 1}`, title: t.slice(0, 24) })),
          },
        ],
      },
    };
  }

  if (stage === STAGES.APPLY_CONFIRM && reply.includes('Are these correct?')) {
    return {
      buttons: {
        body: reply,
        buttons: [
          { id: 'confirm_yes', title: 'Yes, correct' },
          { id: 'confirm_no', title: 'No, edit' },
        ],
      },
    };
  }

  if (stage === STAGES.APPLY_CONFIRM && reply.includes('Which detail would you like to change')) {
    return {
      list: {
        body: reply,
        buttonLabel: 'Choose a field',
        sections: [
          {
            rows: [
              { id: 'field_role', title: 'Role' },
              { id: 'field_name', title: 'Name' },
              { id: 'field_email', title: 'Email' },
              { id: 'field_city', title: 'City' },
            ],
          },
        ],
      },
    };
  }

  return null;
}

// Resolves an inbound attachment to a real, viewable link purely for the
// Admin Panel's live Conversations inbox (see services/conversationsAdmin.js
// + ConversationsInbox.jsx) - completely separate from, and independent of,
// the CV-specific download/upload that already happens in collectApplyField
// during APPLY_CV. That existing path is left entirely untouched here, so
// this can never regress the actual application flow even if it fails - any
// error just falls back to the old "[type attachment]" placeholder text,
// same as before this existed.
//
// Stored in our own DB (mediaStore) rather than Google Drive - the dashboard
// preview doesn't need Drive at all, and depending on it meant every chat
// image/doc broke whenever the shared Drive OAuth token got invalidated by
// "Sign in with Google" being redone in another environment (local vs VPS).
async function resolveMediaForInboxLog({ channel, officeCity, media, inboundPhoneNumberId }) {
  if (!media) return null;
  try {
    const downloaded =
      channel === 'whatsapp'
        ? await whatsapp.downloadMedia(officeCity, media.id, resolveSendOverride(inboundPhoneNumberId))
        : await metaMessaging.downloadAttachment(media.url);

    const filename = media.filename || `attachment_${Date.now()}`;
    let storeBuffer = downloaded.buffer;
    let storeMimeType = downloaded.mimeType;
    // WhatsApp voice notes arrive as Opus-in-Ogg - Chrome's <audio> element
    // has a long-standing weak spot playing that back reliably (duration/
    // playback can silently fail even on a structurally valid file), so the
    // dashboard's own copy is transcoded to MP3, which has universal <audio>
    // support. This never touches the candidate's original file - only what
    // WE display in the dashboard.
    if (media.type === 'audio') {
      storeBuffer = await audioTranscode.transcodeToMp3(downloaded.buffer);
      storeMimeType = 'audio/mpeg';
    }

    const id = mediaStore.saveMedia({ buffer: storeBuffer, mimeType: storeMimeType, filename });
    const displayType = media.type === 'image' || media.type === 'audio' ? media.type : 'document';
    return `/api/media/${id}?type=${displayType}&name=${encodeURIComponent(filename)}`;
  } catch (err) {
    console.error('[flowEngine] Failed to resolve attachment for the Conversations inbox (non-fatal):', err.message);
    return null;
  }
}

// `channel` is 'whatsapp' (default), 'messenger', or 'instagram'.
// `officeCity` only applies to WhatsApp (per-office numbers); Messenger/
// Instagram are single, company-wide accounts, so it's null for those.
// `from` is the raw sender identifier: a WhatsApp phone number, or a
// page-scoped PSID/IGSID for the other two.
async function handleIncomingMessage({ channel = 'whatsapp', officeCity, from, text, media, inboundPhoneNumberId = null }) {
  const contactId = channel === 'whatsapp' ? normalizePakistaniPhone(from) : `${channel}:${from}`;
  const logOffice = officeCity || channel;

  const resolvedMediaLink = await resolveMediaForInboxLog({ channel, officeCity, media, inboundPhoneNumberId });
  logMessage({
    office: logOffice,
    phone: contactId,
    direction: 'in',
    message: text || resolvedMediaLink || `[${media?.type || 'unknown'} attachment]`,
  });

  const { conversation, wasReset } = loadOrCreate(contactId, channel, officeCity || null);
  conversation.channel = channel;
  if (officeCity) conversation.office = officeCity;
  // Which exact WhatsApp number this message arrived on - null for the
  // office's primary number (every conversation before this existed, and
  // the overwhelming majority of conversations going forward too). See
  // services/whatsapp.js getOfficeByPhoneNumberId/db/index.js
  // office_secondary_numbers - every reply below must go back out through
  // this same number, not just the office's default one.
  if (channel === 'whatsapp') conversation.inbound_phone_number_id = inboundPhoneNumberId;
  // A new inbound message always marks the conversation unread - separate
  // from escalation_pending (which only means "asked for HR, not replied to
  // yet") - this is what drives the sidebar's unread count badges (see
  // services/conversationsAdmin.js getThread/getSocialThread, which clear it
  // the moment someone actually opens the thread).
  conversation.unread = 1;

  // Instagram/Messenger never give us a name or handle in the webhook itself
  // (just the raw PSID/IGSID) - fetched once per contact from Meta's Graph
  // API and cached in `data.profileUsername` so the dashboard can show a real
  // name instead of that raw id (see services/conversationsAdmin.js
  // rowToConversation). Kept deliberately separate from `data.name` (the
  // candidate's own typed name from the apply flow below) - this is just
  // their platform profile, not something they explicitly gave HR.
  if (channel !== 'whatsapp' && !conversation.data.profileUsername) {
    try {
      const profile = await metaMessaging.getProfile(channel, from);
      if (profile?.username || profile?.name) {
        conversation.data.profileUsername = profile.username || profile.name;
      }
    } catch (err) {
      console.error(`[flowEngine] Failed to fetch ${channel} profile for ${from} (non-fatal):`, err.message);
    }
  }

  // Human takeover (Conversations inbox in the Admin Panel): a human agent
  // has taken this specific chat over, so the bot must stay completely
  // silent here - no auto-reply, no state-machine progression - until they
  // toggle it back off. The message is still logged/saved above so it shows
  // up live in the inbox either way.
  if (conversation.human_takeover) {
    save(conversation);
    return { contactId, reply: null, stage: conversation.stage };
  }

  const knowledge = getKnowledge();
  let reply;

  if (await isAbusive(text)) {
    // Mid-application, point back to the pending field - showing the 1-5
    // menu there made the next "1" get saved as their name.
    const isApplyStage = Object.prototype.hasOwnProperty.call(messages.PENDING_FIELD_LABELS, conversation.stage);
    reply = isApplyStage
      ? `${messages.abusiveRedirect()}\n\n${messages.guideBackToField(conversation.stage)}`
      : `${messages.abusiveRedirect()}\n\n${currentMenuText(conversation)}`;
  } else {
    reply = await routeMessage(conversation, knowledge, { text, media });
    if (conversation.data.needsHrHandoff) {
      // Same field failed 3 times (see bumpRetry) - stop repeating the
      // question and hand the chat to a person. On WhatsApp the bot then
      // stays silent; on Facebook/Instagram the chat is flagged for HR too.
      delete conversation.data.needsHrHandoff;
      conversation.human_takeover = 1;
      conversation.escalation_pending = 1;
      conversation.unread = 1;
      reply = messages.loopHandoffToHr();
    } else if (wasReset && conversation.application_completed && conversation.completed_city) {
      reply = `${messages.welcomeBackPrefix(conversation.completed_city)}${reply}`;
    }
  }

  // State must be persisted before the reply is sent, per spec Section 7,
  // so a crash between save and send never loses conversation progress.
  save(conversation);

  // HR may have taken this chat over (manual reply / inbox toggle) while the
  // bot was still working out its answer - in that case stay silent.
  const fresh = db.prepare('SELECT human_takeover FROM conversations WHERE contact_id = ?').get(contactId);
  if (fresh?.human_takeover && !conversation.human_takeover) {
    return { contactId, reply: null, stage: conversation.stage };
  }
  if (!reply) return { contactId, reply: null, stage: conversation.stage };

  let waMessageId = null;
  if (channel === 'whatsapp') {
    const interactive = buildWhatsAppInteractive(conversation, knowledge, reply);
    const sendOverride = resolveSendOverride(conversation.inbound_phone_number_id);
    let result;
    if (interactive?.buttons) {
      result = await whatsapp.sendInteractiveButtons(officeCity, from, interactive.buttons, sendOverride);
    } else if (interactive?.list) {
      result = await whatsapp.sendInteractiveList(officeCity, from, interactive.list, sendOverride);
    } else {
      result = await whatsapp.sendText(officeCity, from, reply, sendOverride);
    }
    waMessageId = result?.messages?.[0]?.id || null;
  } else {
    await metaMessaging.sendText(channel, from, reply);
  }
  logMessage({ office: logOffice, phone: contactId, direction: 'out', message: reply, waMessageId });

  return { contactId, reply, stage: conversation.stage };
}

// Messages from the SAME contact are processed strictly one at a time, in
// arrival order. The webhook fires handleIncomingMessage without awaiting,
// so two quick messages (or a text + CV sent together) used to run in
// parallel: both loaded the same conversation state, and whichever saved
// last silently erased the other's progress. Different contacts still run
// fully in parallel.
const contactQueues = new Map();

function serializedHandleIncomingMessage(args) {
  const key = `${args.channel || 'whatsapp'}:${args.from}`;
  const prev = contactQueues.get(key) || Promise.resolve();
  const run = prev.catch(() => {}).then(() => handleIncomingMessage(args));
  const tail = run.catch(() => {});
  contactQueues.set(key, tail);
  tail.then(() => {
    if (contactQueues.get(key) === tail) contactQueues.delete(key);
  });
  return run;
}

module.exports = { handleIncomingMessage: serializedHandleIncomingMessage };
