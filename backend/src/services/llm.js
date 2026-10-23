const Groq = require('groq-sdk');
const { toKnowledgeText, officeRoleRows } = require('../knowledge/companyKnowledge');
const learning = require('./learning');

let client = null;
function getClient() {
  if (!process.env.GROQ_API_KEY) return null;
  if (!client) client = new Groq({ apiKey: process.env.GROQ_API_KEY });
  return client;
}

const MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';

// Models tried, in order, when the configured one is retired/unavailable on
// Groq (Groq returns 404 model_not_found and has already discontinued
// llama-3.3-70b-versatile). Without this, a stale GROQ_MODEL in .env silently
// disables every AI answer and the bot falls back to keyword matching only -
// candidates' real questions then go unanswered (see conversation/flowEngine.js).
const FALLBACK_MODELS = ['openai/gpt-oss-120b', 'llama-3.1-8b-instant'];
let warnedAboutFallback = false;

// Every Groq chat call in this file goes through here - identical to calling
// groq.chat.completions.create directly, except a model_not_found error
// transparently retries with the next fallback model instead of failing.
async function createChat(params) {
  const groq = getClient();
  const candidates = [MODEL, ...FALLBACK_MODELS.filter((m) => m !== MODEL)];
  let lastErr = null;
  for (const model of candidates) {
    try {
      const completion = await groq.chat.completions.create({ ...params, model });
      if (model !== MODEL && !warnedAboutFallback) {
        warnedAboutFallback = true;
        console.warn(`[llm] GROQ_MODEL "${MODEL}" is unavailable - using "${model}" instead. Set GROQ_MODEL in .env to a current model to silence this.`);
      }
      return completion;
    } catch (err) {
      lastErr = err;
      if (!/model_not_found|does not exist|decommissioned/i.test(String(err.message))) throw err;
    }
  }
  throw lastErr;
}

// Admin-taught Q&A pairs (Learning Center) rendered as extra facts, so a
// close paraphrase of a question an admin already answered still gets
// answered correctly by the LLM, not just an exact-text match.
function customFaqsText() {
  const faqs = learning.listFaqs();
  if (!faqs.length) return '';
  return `\nAdditional Q&A learned from past candidate questions:\n${faqs
    .map((f) => `Q: ${f.question}\nA: ${f.answer}`)
    .join('\n')}`;
}

// `allowSmallTalk` is false whenever the candidate is actively mid-application
// (a specific field is pending - see conversation/flowEngine.js tryFreeForm's
// pendingStage) - a real regression found live: with small talk always
// enabled, mistyping/mistakenly sending "hi" while the bot was waiting for
// an email address got a generic "glad to help!" chat reply instead of the
// actual field-validation retry ("that doesn't look like a valid email..."),
// leaving the candidate stuck with no idea what to do next. Small talk is
// only ever appropriate at the main menu / free-chat, never while a specific
// answer is expected.
function buildSystemPrompt(knowledge, allowSmallTalk) {
  const smallTalkInstruction = allowSmallTalk
    ? `

If the message is small talk rather than a real question - a thank-you, a friendly greeting outside
the usual "hi", asking if you're a bot/real person, or a casual pleasantry - do NOT reply
NOT_RELEVANT for these. Instead give a brief, warm, professional acknowledgment (one short sentence)
and invite them to ask about roles, salary, timings, or applying. Example shape only, don't reuse
verbatim: "Glad to help! Feel free to ask about our open roles, salary, or timings anytime."`
    : `

The candidate is currently in the middle of providing a specific piece of information (e.g. their
name, email, or city) - if the message is small talk, a greeting, or anything that isn't a genuine
question answerable from the facts below, respond with EXACTLY NOT_RELEVANT rather than chatting -
they need to be guided back to what's actually being asked, not distracted with a reply here.`;

  return `You are a helpful recruitment assistant for Aims Technologies, a BPO company in Pakistan,
chatting with a job candidate on WhatsApp.

RULE #1, no exceptions: your entire reply must be 100% in English, every single word, even when
the candidate's question is long, complex, or written entirely in Urdu script or Roman Urdu. Never
answer partly or fully in Urdu/Roman Urdu, no matter how naturally it would flow - translate the
whole answer to English. Do not ask them to switch languages either - just answer in English.

Answer their question naturally and conversationally using ONLY the facts below - never invent,
guess, or use outside knowledge. The candidate is not limited to a fixed menu of questions - answer
whatever they realistically ask, as long as it's answerable from the facts below. Keep the answer
under 40 words, warm and direct, no markdown.

If the message is a genuine question or request that ISN'T covered by the facts below (general
knowledge, current events, personal opinions, anything about a different company, etc.), respond
with EXACTLY NOT_RELEVANT - do not guess or answer from outside knowledge just because it seems
harmless.
${smallTalkInstruction}

Never open an answer with a bare "No" or "No!" before explaining - it reads as curt and confusing.
If a yes/no question needs correcting (e.g. they named the wrong city/detail), lead with the
correct information instead, e.g. "We do have an office in Islamabad" rather than "No, ...".

Always spell out full names exactly as given in the facts below (e.g. "Islamabad", "Faisalabad",
"Lahore") - never invent abbreviations or shorthand (e.g. never write "ISB"/"FSD"/"LHR") that
don't literally appear in the facts.

Formatting: capitalize ONLY the very first letter of each sentence, exactly like normal English
prose - every other word stays in its normal case (never Title Case, never capitalize every word).
Punctuate naturally - a "!" is welcome where it genuinely adds warmth (confirming good news, a
friendly greeting), but never more than one per message, and never on serious topics (policies,
deductions, terminations). Stay professional throughout - warm, not casual or gimmicky. Do not
start an answer with filler words like "Generally," - answer directly.

If the question cannot be answered from the facts below, respond with EXACTLY the single token:
NOT_RELEVANT

FACTS:
${toKnowledgeText(knowledge)}
${customFaqsText()}`;
}

// Direct match against admin-approved FAQs (Learning Center) - checked
// before Groq/keyword fallback so a human-taught answer always wins over
// whatever the LLM might otherwise improvise, and still works with no Groq
// API key configured at all. Exact/substring match first, then a loose
// word-overlap match for reasonably close paraphrases.
// Strips punctuation before word-splitting so e.g. "insurance?" still
// matches "insurance" - without this, any paraphrase ending right after a
// keyword (a very common shape for a question) would fail to match at all.
function normalizedWords(text) {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .split(/\s+/)
    .filter((w) => w.length > 3);
}

function matchCustomFaq(question) {
  const q = (question || '').toLowerCase().trim();
  if (!q) return null;
  const faqs = learning.listFaqs();
  if (!faqs.length) return null;

  for (const faq of faqs) {
    const fq = faq.question.toLowerCase().trim();
    if (fq && (q.includes(fq) || fq.includes(q))) return faq.answer;
  }

  // Jaccard similarity (overlap / union), not overlap-over-FAQ-length alone -
  // the old measure let a single shared common word (e.g. "office") "match"
  // ANY short taught FAQ at 50%+, hijacking completely unrelated questions
  // (a real production bug: "is there an office in Faisalabad?" was matching
  // an unrelated taught FAQ about Sargodha purely because both mention
  // "office"). Jaccard requires the two questions to actually be *mostly*
  // about the same words, not just share one, while still matching genuine
  // paraphrases (verified against the "medical insurance" paraphrase case).
  const qWords = new Set(normalizedWords(q));
  for (const faq of faqs) {
    const fqWords = new Set(normalizedWords(faq.question));
    if (!fqWords.size) continue;
    const overlap = [...fqWords].filter((w) => qWords.has(w)).length;
    const union = new Set([...fqWords, ...qWords]).size;
    if (overlap / union >= 0.34) return faq.answer;
  }

  return null;
}

// Keyword-based answerer used whenever Groq isn't configured (or errors/
// says NOT_RELEVANT) - covers the common candidate questions (salary,
// timings, location, benefits, etc.) without needing any external API key,
// so free-form Q&A works out of the box. Roman Urdu keywords included since
// candidates commonly type in Roman Urdu.
// Order matters: entries are checked top-to-bottom and the first keyword
// match wins, so more specific multi-word phrases are listed BEFORE broad
// single-word/generic ones (e.g. "mobile phone" before the bare "shift"
// that timings uses, "leave"-related phrases before the generic "kitni").
// Otherwise a question like "kitni leaves milti hain" would incorrectly
// match the salary entry just because "kitni" also appears there.
const KEYWORD_ANSWERS = [
  {
    keywords: ['dress code', 'dress', 'wear', 'attire', 'uniform'],
    answer: (k) => k.companyPolicies?.dressCode,
  },
  {
    keywords: ['leave policy', 'leave', 'leaves', 'chutti', 'chhutti', 'annual leave', 'casual leave', 'sick leave'],
    answer: (k) => k.companyPolicies?.leavePolicy,
  },
  {
    keywords: ['gate pass', 'half day', 'half leave'],
    answer: (k) => k.companyPolicies?.gatePassAndHalfDay,
  },
  {
    keywords: ['coming late', 'being late', 'tardy', 'tardiness', 'late policy', 'late arrival'],
    answer: (k) => k.companyPolicies?.tardyPolicy,
  },
  {
    keywords: ['resign', 'resignation', 'notice period', 'quit'],
    answer: (k) => k.companyPolicies?.resignationPolicy,
  },
  {
    keywords: ['full and final', 'f&f', 'final settlement'],
    answer: (k) => k.companyPolicies?.fullAndFinalSettlement,
  },
  {
    keywords: ['code of conduct', 'discipline', 'zero tolerance', 'harassment', 'misconduct'],
    answer: (k) => k.companyPolicies?.codeOfConduct,
  },
  {
    keywords: ['corrective action', 'vca', 'wca', 'fca'],
    answer: (k) => k.companyPolicies?.correctiveActionPolicy,
  },
  {
    keywords: ['mobile phone', 'usb', 'it policy', 'laptop', 'smart watch', 'phone allowed', 'phones allowed'],
    answer: (k) => k.companyPolicies?.itPolicy,
  },
  {
    keywords: ['holiday', 'holidays', 'off day', 'weekly off', 'saturday off', 'saturday holiday'],
    answer: (k) => k.holidaySchedule,
  },
  {
    keywords: ['mission', 'vision', 'philosophy', 'goal of the company', 'company culture'],
    answer: (k) =>
      k.companyProfile ? `Mission: ${k.companyProfile.mission} Vision: ${k.companyProfile.vision}` : 'NOT_RELEVANT',
  },
  {
    keywords: ['department', 'departments', 'how many employees', 'how many people work'],
    answer: (k) =>
      k.companyProfile
        ? `We have ${k.companyProfile.employeeCount} employees across departments: ${k.companyProfile.departments.join(', ')}.`
        : 'NOT_RELEVANT',
  },
  {
    keywords: ['certification', 'certified', 'iso', 'secp', 'license', 'licence'],
    answer: (k) => k.companyProfile?.certifications,
  },
  {
    // No per-role keyword matching here (this is only the no-Groq-API-key
    // fallback) - if every open role shares the same salary, the simple
    // combined line is accurate; if roles genuinely differ, list each one
    // instead of quoting a single (possibly wrong) figure.
    keywords: ['salary', 'pay', 'paisa', 'paisay', 'income', 'stipend', 'wage'],
    answer: (k) => {
      const rows = officeRoleRows(k);
      const salaries = new Set(rows.map((r) => r.salary));
      if (salaries.size <= 1) {
        return `The basic salary for our ${k.openRoles.map((r) => r.title).join('/')} role is PKR ${k.basicSalary}. ${k.basicSalaryNote}`;
      }
      return `Basic salary by office and role: ${rows.map((r) => `${r.city} ${r.title} - PKR ${r.salary}`).join(', ')}.`;
    },
  },
  {
    keywords: ['timing', 'timings', 'working hours', 'shift timing', 'kab tak', 'shift'],
    answer: (k) => {
      const rows = officeRoleRows(k);
      const hours = new Set(rows.map((r) => r.workingHours));
      if (hours.size <= 1) return `Our working hours are ${k.workingHours}.`;
      return `Working hours by office and role: ${rows.map((r) => `${r.city} ${r.title} - ${r.workingHours}`).join(', ')}.`;
    },
  },
  {
    keywords: ['remote', 'work from home', 'wfh', 'onsite', 'on-site', 'on site', 'ghar se kaam', 'ghar se'],
    answer: (k) => k.workArrangement,
  },
  {
    keywords: ['transport', 'pickup', 'pick and drop', 'pick-up', 'drop off'],
    answer: (k) => k.employeeBenefits.fuelTransportAllowance,
  },
  {
    keywords: ['growth', 'promotion', 'promoted', 'career', 'training'],
    answer: (k) => k.employeeBenefits.growthLadder,
  },
  {
    keywords: ['women', 'female', 'ladies', 'girl'],
    answer: (k) => k.employeeBenefits.womenEmpowerment,
  },
  {
    keywords: ['what do you do', 'what does aims', 'kya karte', 'company do', 'about aims', 'about the company'],
    answer: (k) => `We provide: ${k.coreServices.map((s) => `${s.name} (${s.description})`).join('; ')}.`,
  },
  {
    keywords: ['founder', 'ceo', 'owner', 'who started', 'when was aims'],
    answer: (k) => `Aims Technologies was founded ${k.founded}. ${k.legacy}.`,
  },
  {
    keywords: ['role', 'vacancy', 'job', 'hiring', 'position', 'openings'],
    answer: (k) => `We are currently hiring for: ${k.openRoles.map((r) => r.title).join(', ')}.`,
  },
  {
    keywords: ['address', 'location', 'kahan', 'where is', 'office is'],
    answer: (k) =>
      `Our offices: ${Object.entries(k.offices)
        .map(([city, o]) => `${city} - ${o.address}`)
        .join('; ')}.`,
  },
];

function localKeywordAnswer(question, knowledge) {
  const q = (question || '').toLowerCase();
  if (!q.trim()) return 'NOT_RELEVANT';
  for (const entry of KEYWORD_ANSWERS) {
    if (entry.keywords.some((kw) => q.includes(kw))) {
      return entry.answer(knowledge) || 'NOT_RELEVANT';
    }
  }
  return 'NOT_RELEVANT';
}

// Returns either a short answer string, or the literal string "NOT_RELEVANT".
// Tries Groq first (if configured) for the most natural/flexible answers,
// then falls back to the local keyword matcher above - so free-form
// questions are answered accurately even with no Groq API key set up.
// `allowSmallTalk` (default true) - pass false whenever the caller is
// actively collecting a specific field (see conversation/flowEngine.js
// tryFreeForm) so an off-hand greeting/small-talk message mid-application
// gets NOT_RELEVANT (and the real field-validation retry) instead of a chat
// reply that leaves the candidate stuck with no guidance on what to do next.
async function answerFromKnowledgeBase(question, knowledge, { allowSmallTalk = true } = {}) {
  const faqAnswer = matchCustomFaq(question);
  if (faqAnswer) return faqAnswer;

  const groq = getClient();

  if (groq) {
    try {
      const completion = await createChat({
        temperature: 0,
        max_tokens: 900, // reasoning models spend tokens thinking first - 120 left no room for the actual answer
        messages: [
          { role: 'system', content: buildSystemPrompt(knowledge, allowSmallTalk) },
          { role: 'user', content: question },
        ],
      });

      const text = completion.choices?.[0]?.message?.content?.trim();
      if (process.env.LLM_DEBUG) console.log('[llm-debug] finish=', completion.choices?.[0]?.finish_reason, 'text=', JSON.stringify(text));
      if (text && text !== 'NOT_RELEVANT') return text;
    } catch (err) {
      console.error('[llm] answerFromKnowledgeBase failed, falling back to keyword match:', err.message);
    }
  }

  return localKeywordAnswer(question, knowledge);
}

// Secondary abuse/tone check used alongside the local bad-words list
// (utils/profanity.js) for phrasing the local list would miss. Fails closed
// to "not abusive" on any error so a Groq outage never blocks the flow.
async function classifyTone(text) {
  const groq = getClient();
  if (!groq) return { abusive: false };

  try {
    const completion = await createChat({
      temperature: 0,
      max_tokens: 300, // reasoning models need headroom before the one-word label
      messages: [
        {
          role: 'system',
          content:
            'Classify if the following message is abusive, profane, or hostile toward the recipient. Reply with exactly one word: ABUSIVE or FINE.',
        },
        { role: 'user', content: text },
      ],
    });
    const answer = completion.choices?.[0]?.message?.content?.trim().toUpperCase();
    return { abusive: answer === 'ABUSIVE' };
  } catch (err) {
    console.error('[llm] classifyTone failed:', err.message);
    return { abusive: false };
  }
}

// Turns one Microsoft Teams department-group message (e.g. "Ali Khan
// uninformed late, Sara approved leave today, Bilal absent - didn't call")
// into structured attendance entries - used by services/teamsSync.js so HR
// never has to retype into the tardy classification dropdown what a
// department already typed into Teams. `roster` is THIS message's own
// office's known employees only (see teamsSync.js buildRoster) - the model
// is instructed to only ever match a name against this list, never invent
// an employeeId, so a stray "employeeId" in its output is always traceable
// to a real person in that specific office. `messageDateIso` ('YYYY-MM-DD')
// is what "today"/no-date-mentioned resolves to, taken from the Teams
// message's own timestamp (Karachi wall-clock date), never the server's
// current date - so a sync that runs hours later still attributes an entry
// to the day it was actually reported for.
// Returns [] (never throws) on any failure/no API key - the caller treats
// that as "nothing could be auto-parsed from this message" and queues it
// for manual review instead, same as a low-confidence result would be.
async function parseAttendanceMessage(text, roster, messageDateIso) {
  const groq = getClient();
  if (!groq || !text || !text.trim()) return [];

  const rosterList = roster.map((r) => `${r.employeeId} :: ${r.name}`).join('\n') || '(no known employees for this office yet)';

  const systemPrompt = `You read one message from a company department's Microsoft Teams group chat, where someone reports which staff were late or absent that day. Extract every person mentioned into a strict JSON object of the shape {"entries": [...]}.

Each entry must be: {"name": string (name as written in the message), "employeeId": string or null, "classification": one of "informed_late","uninformed_late","informed_absent","uninformed_absent","approved_leave","unapproved_leave", or null, "date": "YYYY-MM-DD", "confidence": number from 0 to 1}.

Rules:
- "employeeId" MUST be copied exactly from this roster (match the name against it) - if no roster entry clearly matches, use null. NEVER invent an id.
- Only this office's roster is valid:
${rosterList}
- "classification": informed = they told someone in advance / called in; uninformed = no notice given; absent = did not come to the office at all that day; late = came in late; leave = a planned day off (approved = manager already approved it, unapproved = not yet approved). If the message doesn't make informed/uninformed or approved/unapproved clear, pick your best reading, but lower "confidence" accordingly.
- "date": if the message names a specific date, use it; otherwise use today = ${messageDateIso}.
- "confidence": 1.0 only when the name unambiguously matches exactly one roster entry AND the classification is explicit in the text. Lower it for any ambiguity (multiple similar names, unclear reason, nickname-only match, etc).
- If the message mentions no staff attendance at all (small talk, an unrelated work message), return {"entries": []}.
- Output ONLY the JSON object, nothing else.`;

  try {
    const completion = await createChat({
      temperature: 0,
      max_tokens: 800,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: text },
      ],
    });
    const raw = completion.choices?.[0]?.message?.content;
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed.entries)) return [];
    return parsed.entries.filter((e) => e && typeof e.name === 'string');
  } catch (err) {
    console.error('[llm] parseAttendanceMessage failed:', err.message);
    return [];
  }
}

module.exports = { answerFromKnowledgeBase, classifyTone, parseAttendanceMessage };
