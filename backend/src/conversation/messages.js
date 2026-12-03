// All bot-facing copy lives here so wording changes never require touching
// flow logic. Every message is kept short per spec Section 7 (1-4 lines).

const { officeRoleRows, roleTerms, openRolesAt } = require('../knowledge/companyKnowledge');
const messageTemplates = require('../services/messageTemplates');

// One flat menu covering everything a candidate can ask for up front,
// including "Contact with HR" (escalates straight to a human - see
// flowEngine.js's key === '5' handler - no separate sub-menu), and no
// separate General Information sub-menu (its 3 options - locations, timings,
// salary - are merged directly into this same first message instead of
// requiring a second step to reach them).
// The "[Aims Bot] 🤖" tag identifies this as the automated bot talking - only
// on the main menu (a one-time identifier when a conversation starts/resets
// to the top level), not on every message, since a human agent's replies
// during takeover (see services/conversationsAdmin.js sendHumanReply) go out
// through this exact same channel and should never carry this tag.
// "Connect with HR" is a WhatsApp-only option (per explicit instruction) -
// Facebook/Instagram menus stop at 4. The wording around {{options}} is
// editable per office in Message Templates ("Main Menu").
function menuOptions(channel) {
  const base = ['1️⃣ Applying For Job', '2️⃣ Office Locations', '3️⃣ Office Timings', '4️⃣ Basic Salary'];
  if (channel === 'whatsapp' || channel == null) {
    return `${[...base, '5️⃣ Connect with HR'].join('\n')}\n\nReply with 1, 2, 3, 4, or 5.`;
  }
  return `${base.join('\n')}\n\nReply with 1, 2, 3, or 4.`;
}

function mainMenu(channel, city) {
  const scopeCity = channel === 'whatsapp' || channel == null ? city : null;
  return messageTemplates
    .renderTemplate('main_menu', { city: scopeCity, role: null, vars: { options: menuOptions(channel), city: scopeCity || '' } })
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Sent ONCE when a WhatsApp candidate picks "Connect with HR" - after it the
// bot stays silent in that chat (human takeover). Editable per office in
// Message Templates ("Connect with HR").
function contactHrAck(city) {
  const { getKnowledge } = require('../services/companyInfo');
  const office = (city && getKnowledge().offices?.[city]) || {};
  return messageTemplates
    .renderTemplate('hr_handoff', {
      city,
      role: null,
      vars: { city: city || '', callNumber: office.callNumber || office.whatsapp || '', landline: office.landline || '' },
    })
    .trim();
}

// Sent instead of asking the same question a third time.
function loopHandoffToHr() {
  return `Sorry, I'm having trouble understanding. 🙏 I've passed your chat to our HR team - someone will reply to you here shortly.`;
}

function welcomeBackPrefix(completedCity) {
  return `Welcome back! Your application is already on file with our ${completedCity} team. `;
}

// Single-role fast path (the common case): combines the "we're hiring for
// X" announcement with the first question in one message, matching the
// original spec wording exactly.
function rolesOpenIntro(knowledge) {
  const roles = openRolesAt(knowledge).map((r) => r.title).join(', ');
  return `We are currently hiring for: ${roles} 🎉

To apply, I'll need a few quick details. What is your full name?`;
}

// Multi-role path: the candidate must pick which open role they're applying
// for before anything else is collected.
function askWhichRole(openRoles) {
  const lines = openRoles.map((r, i) => `${i + 1}. ${r.title}`).join('\n');
  return `We are currently hiring for multiple roles! 🎉

${lines}

Reply with the role number you'd like to apply for.`;
}

function invalidRole() {
  return `Please reply with the number next to the role you'd like to apply for.`;
}

function askNameForRole(roleTitle) {
  return `Great! To apply for ${roleTitle}, I'll need a few quick details. What is your full name?`;
}

function askEmail() {
  return `Thanks! What is your email address?`;
}

// Only asked on Messenger/Instagram - unlike WhatsApp, those platforms never
// hand us a real phone number, so it has to be collected explicitly so HR
// has a way to actually contact the candidate.
function askPhone() {
  return `Thanks! What's the best WhatsApp/phone number for our HR team to reach you on? (e.g. 03001234567)`;
}

function invalidPhone() {
  return `That doesn't look like a valid Pakistani phone number. Could you share it again? (e.g. 03001234567)`;
}

function invalidEmail() {
  return `That doesn't look like a valid email address. Could you please share it again? (e.g. name@example.com)`;
}

// Shown specifically when the candidate's input starts with "@" but still
// isn't a valid address after stripping it (e.g. a double "@" typo) - names
// the actual mistake instead of repeating the generic prompt, which otherwise
// reads as the bot not understanding what's wrong.
function invalidEmailStrayAt() {
  return `That still doesn't look right - looks like there's an extra "@" in there. Please send it in the exact format name@example.com, with no "@" before your username.`;
}

function askCity() {
  return `Which city do you currently live in?

1. Faisalabad
2. Lahore
3. Islamabad

Reply with 1, 2, or 3.`;
}

function invalidCity() {
  return `Please reply with 1 for Faisalabad, 2 for Lahore, or 3 for Islamabad.`;
}

function askCv(channel) {
  const how = channel === 'whatsapp' ? 'as a WhatsApp attachment' : 'as an attachment';
  return `Almost done! Please attach your CV/Resume (PDF, Word doc, or image) ${how}.`;
}

function invalidCv() {
  return `I didn't receive a file. Please attach your CV/Resume as a document or image.`;
}

// Shown when the candidate explicitly can't provide an email right now
// (see EXCUSE_RE in flowEngine.js) - the application still proceeds without
// blocking on it.
function emailSkippedNudge() {
  return `No problem, we'll proceed without an email for now.`;
}

// Shown when the candidate explicitly can't attach a CV right now - the
// application still proceeds to confirmation/scheduling; they bring a
// physical copy to the interview instead.
function cvHardCopyNudge() {
  return `No problem! Just bring a hard copy of your CV/Resume with you to the interview.`;
}

// A candidate backing out mid-application (see DECLINE_APPLY_RE in
// flowEngine.js) - acknowledges it plainly and returns to the main menu,
// rather than silently discarding their message or treating it as data.
function declinedApplyAck() {
  return `No problem at all! Your application has been cancelled - just reply "menu" anytime if you change your mind.`;
}

function cvUploadFailed() {
  return `Sorry, something went wrong saving your CV. Please try attaching it again.`;
}

// `channel` changes how we say we'll be in touch: on WhatsApp we already
// have their number since it's auto-captured; on Messenger/Instagram we
// collected a phone number explicitly (see askPhone), so HR reaches them
// there instead of "this" number.
// ctx = { knowledge, city, role, name, channel } - editable from Admin
// Settings -> Message Templates ("Application Received").
function applicationConfirmation(ctx) {
  const contactLine =
    ctx.channel === 'whatsapp'
      ? 'Our HR team will contact you directly on this WhatsApp number.'
      : 'Our HR team will contact you directly on the phone number you provided.';
  return renderScoped('application_confirmation', ctx, { contactLine });
}

function confirmationSummary(data) {
  const phoneLine = data.phone ? `📱 Phone: ${data.phone}\n` : '';
  const emailLine = data.emailSkipped ? `📧 Email: No Email\n` : `📧 Email: ${data.email}\n`;
  const cvLine = data.cvSkipped ? `📎 CV: No CV (will bring a hard copy to the interview)` : `📎 CV: Received`;
  return `Thank you! Here are the details you've provided:

💼 Role: ${data.jobTitle}
👤 Name: ${data.name}
${phoneLine}${emailLine}📍 City: ${data.livingCity}
${cvLine}

Are these correct? Reply "yes" to confirm, or let me know if you'd like to change any detail.`;
}

function askWhichFieldToChange(includePhone) {
  const fields = includePhone ? 'role, name, phone, email, or city' : 'role, name, email, or city';
  return `No problem! Which detail would you like to change — ${fields}? (Reply with the field name)`;
}

function reAskName() {
  return `Sure, what should I update your full name to?`;
}

function reAskEmail() {
  return `Sure, what should I update your email address to?`;
}

function reAskCity() {
  return `Sure, which city do you currently live in?

1. Faisalabad
2. Lahore
3. Islamabad

Reply with 1, 2, or 3.`;
}

function reAskPhone() {
  return `Sure, what's the best phone number for our HR team to reach you on?`;
}

// Sent right after the candidate confirms their details are correct.
// `office` is the knowledge.offices[city] entry for the candidate's
// SELECTED LIVING CITY (not necessarily the number they messaged).
// `shiftHours` is THIS candidate's office+role's current working hours (see
// knowledge/companyKnowledge.js roleTerms, Company Info -> Offices -> Hiring
// details) - a real glitch found live: this invite used to quote a
// hardcoded "3:00 PM to 12:00 AM" no matter what was actually saved there,
// so changing a shift's timings in Company Info never reached candidates.
// Editable from Admin Settings -> Message Templates (see routes/admin.js
// GET/PUT /message-templates/interview-invite) - config key
// 'interview_invite_template' holds the admin's custom version, if any;
// {{placeholders}} are substituted below. Kept as the literal default text
// (not just documentation) so "Reset to default" in the UI, and every
// candidate who gets this message before an admin ever customizes it, see
// EXACTLY this wording - zero behavior change until someone actually edits it.
const DEFAULT_INTERVIEW_INVITE_TEMPLATE = messageTemplates.DEFAULT_INTERVIEW_INVITE;

function formatSalary(v) {
  const n = Number(String(v).replace(/,/g, ''));
  return Number.isFinite(n) && String(v).trim() !== '' ? n.toLocaleString('en-US') : String(v ?? '');
}

// Every {{placeholder}} value for ONE candidate at ONE office for ONE
// position, read live from Company Info on every send - so editing an
// address/number/salary there changes the very next message, no code change.
// `callNumber` is the "HR Contact Number" field in Company Info; falls back to
// the office WhatsApp number if it was left blank.
function candidateVars({ knowledge, city, role, name, dateStr }) {
  const office = knowledge.offices?.[city] || {};
  const terms = roleTerms(knowledge, city, { title: role });
  return {
    name: name || '',
    role: role || '',
    city: city || '',
    date: dateStr || '',
    interviewWindow: terms.interviewWindow,
    shiftHours: terms.workingHours,
    salary: formatSalary(terms.salary),
    jobDetails: terms.jobDetails,
    requirements: terms.requirements,
    address: office.address || '',
    mapsLink: office.mapsLink || '',
    locationLine: office.mapsLink ? `\n\nLocation: ${office.mapsLink}` : '',
    landline: office.landline || '',
    callNumber: office.callNumber || office.whatsapp || '',
    whatsapp: office.whatsapp || '',
    email: office.email || '',
    website: knowledge.website || '',
  };
}

// The rendered text, tidied: placeholders that resolved to blank (e.g. no
// job details set for this position) never leave 3+ empty lines behind.
function renderScoped(key, ctx, extraVars = {}) {
  const text = messageTemplates.renderTemplate(key, {
    city: ctx.city,
    role: ctx.role,
    vars: { ...candidateVars(ctx), ...extraVars },
  });
  return text.replace(/\n{3,}/g, '\n\n').trim();
}

// ctx = { knowledge, city, role, name, dateStr }
function interviewInvite(ctx) {
  return renderScoped('interview_invite', ctx);
}

// Candidate asked to reschedule to a specific day - by default the same
// interview invite again, just with the new day ({{interviewInvite}}).
function rescheduleConfirmed(ctx) {
  return renderScoped('reschedule_confirmed', ctx, { interviewInvite: interviewInvite(ctx) });
}

// Candidate re-applied to the SAME city within the 20-day cooldown after
// their existing interview_date (see flowEngine.js's RESCHEDULE_COOLDOWN_MS)
// - reminds them of the interview already on file instead of silently
// booking a brand new slot on top of it.
function alreadyHasRecentInterview(ctx) {
  return renderScoped('existing_interview_reminder', ctx);
}

// Admin Settings -> Message Templates live preview. `body` = unsaved text
// being edited (null = whatever would be sent right now for that scope).
function previewTemplate(key, { knowledge, city, role, body }) {
  const ctx = { knowledge, city, role, name: 'Ali Khan', dateStr: 'Monday, December 1' };
  const extra = {
    interviewInvite: interviewInvite(ctx),
    contactLine: 'Our HR team will contact you directly on this WhatsApp number.',
    options: menuOptions('whatsapp'),
  };
  if (body == null) return renderScoped(key, ctx, extra);
  return messageTemplates
    .render(body, { ...candidateVars(ctx), ...extra })
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// The chosen position isn't open at the city the candidate picked (Company
// Info > Hiring details > "Hiring at <city>" switched off).
function roleNotOpenInCity(roleTitle, city, rolesThere) {
  return `Sorry, we're not hiring for ${roleTitle} at our ${city} office right now.

Positions currently open in ${city}:
${rolesThere.map((r, i) => `${i + 1}. ${r.title}`).join('\n')}

Reply with the position number to apply for one of these in ${city}, or reply with another city.`;
}

function cityNotHiring(city) {
  return `Sorry, our ${city} office isn't hiring right now. Please choose another city (1. Faisalabad 2. Lahore 3. Islamabad), or reply "menu".`;
}

// Existing interview date has already passed (candidate missed it) - never
// quote a past date as if it were still upcoming.
function pastInterviewOnFile(name, dateStr, callNumber) {
  return `Hi ${name}! Our records show your Walk-in Interview was scheduled for *${dateStr}*, which has already passed.

If you'd like a new interview date, just reply with your preferred day (e.g. "reschedule to Monday")${callNumber ? `, or contact HR: ${callNumber}` : ''}.`;
}

function rescheduleDayFull(requestedStr, nextStr) {
  return `${requestedStr} is already fully booked, so I've scheduled you for the next available day instead - *${nextStr}*.`;
}

function rescheduleNoApplication() {
  return `I couldn't find an interview on file for you to reschedule. Reply "1" to apply and I'll book you a new interview date.`;
}

// A real question (e.g. "minimum age to apply?") the bot has no verified
// answer for - forwarded to HR instead of being mistaken for an apply request.
function questionForwardedToHr(extra) {
  return `Thank you for your question. 🙏 I've passed it to our HR team and someone will reply to you here shortly.${extra ? `\n\n${extra}` : ''}`;
}

function rescheduleSundayClosed() {
  return `Our office is closed on Sundays, so I'm not able to schedule an interview that day. Could you suggest another day (Monday–Saturday)?`;
}

function rescheduleFirstSaturdayClosed() {
  return `The first Saturday of the month is a paid company holiday, so I'm not able to schedule an interview that day. Could you suggest another day?`;
}

// Falls back to a Google Maps search URL built from the address when an
// office has no saved custom mapsLink - still a real, clickable pin.
function mapsLinkFor(office) {
  if (office.mapsLink) return office.mapsLink;
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(office.address)}`;
}

function askWhichOfficeLocation() {
  return `📍 Which office's location would you like?

1. Faisalabad
2. Lahore
3. Islamabad

Reply with the city name.`;
}

// A candidate asking for "the office location" gets exactly ONE office's
// details (whichever they specified, or whichever they picked after being
// asked) - never all 3 dumped at once.
function officeLocationDetail(city, office) {
  return `📍 *${city} Office*
${office.address}
☎️ ${office.landline}

🗺️ Google Maps: ${mapsLinkFor(office)}`;
}

// A candidate asking about their interview result/status (see flowEngine.js
// tryResultQuestion) - per explicit instruction, the bot never guesses at or
// discloses an actual result, it just gives them a way to check directly
// with HR. Used when their office is known (from the message itself, their
// application, or which office's number they're messaging).
function interviewResultPending(office) {
  return `HR will share the result with you shortly. If you'd like to check sooner, you can directly contact HR: ${office.callNumber}`;
}

// Same as interviewResultPending, but for when we don't know which office
// this candidate belongs to (e.g. a channel with no per-office concept) -
// lists every office's HR number instead of guessing wrong.
function interviewResultPendingAnyOffice(offices) {
  return `HR will share the result with you shortly. If you'd like to check sooner, you can directly contact HR:

Faisalabad: ${offices.Faisalabad.callNumber}
Lahore: ${offices.Lahore.callNumber}
Islamabad: ${offices.Islamabad.callNumber}`;
}

// Salary and working hours come per office AND per role (Company Info >
// Offices > "Hiring details") - the same job can pay differently in each
// office. When every office shares the same figures (the common case) the
// short combined answer is used; otherwise each office is listed separately
// so no candidate is quoted another office's pay.
function officeTimings(knowledge) {
  const rows = officeRoleRows(knowledge);
  const hoursSet = new Set(rows.map((r) => r.workingHours));
  if (hoursSet.size <= 1) {
    // The one value every office/position actually shares - NOT the
    // company-wide default, which may differ from what HR saved per office.
    const [only] = hoursSet;
    return `Our working hours: ${only || knowledge.workingHours}.\n\n${menuFooter()}`;
  }
  const lines = rows.map((r) => `${r.city} - ${r.title}: ${r.workingHours}`).join('\n');
  return `Our working hours by office and role:\n${lines}\n\n${menuFooter()}`;
}

function basicSalaryAnswer(knowledge) {
  const rows = officeRoleRows(knowledge);
  const womenBonus = knowledge.employeeBenefits.womenEmpowerment.match(/\d+%/)?.[0] || '5%';
  const salarySet = new Set(rows.map((r) => r.salary));
  if (salarySet.size <= 1) {
    const roleNames = [...new Set(rows.map((r) => r.title))].join('/');
    const [only] = salarySet;
    return `The basic salary for our ${roleNames} role is PKR ${only ?? knowledge.basicSalary}. ${knowledge.basicSalaryNote} Female employees also receive an additional ${womenBonus} bonus.\n\n${menuFooter()}`;
  }
  const lines = rows.map((r) => `${r.city} - ${r.title}: PKR ${r.salary}`).join('\n');
  return `Basic salary by office and role:\n${lines}\n\n${knowledge.basicSalaryNote} Female employees also receive an additional ${womenBonus} bonus.\n\n${menuFooter()}`;
}

function menuFooter() {
  return `Reply "menu" to go back, or "1" to see open roles.`;
}

function sorryCannotAnswer() {
  return `I'm sorry, I couldn't quite understand that. 🙏 Could you please explain what you'd like to know? Or choose one of the options below.`;
}

// A candidate expressing frustration/dissatisfaction (see FRUSTRATION_RE in
// flowEngine.js) - genuinely different from the generic "couldn't
// understand" fallback, which reads as tone-deaf toward someone who's
// already annoyed. Acknowledges it directly instead of pretending not to
// notice, then offers a concrete next step.
function frustrationAck() {
  return `I'm sorry for the trouble, and I understand the frustration. 🙏 Let me help right away - please let me know what you need, or our HR team can follow up directly.`;
}

function abusiveRedirect() {
  return `I'm sorry, I can't respond to that. 🙏 Let's keep this a respectful conversation focused on Aims Technologies - how may I help you today?`;
}

function alreadyAppliedNudge(city) {
  return `You already have an application on file with our ${city} team — our HR team will reach out on this number. Reply "menu" for other options.`;
}

const PENDING_FIELD_LABELS = {
  APPLY_ROLE: 'choice of role (reply with the role number)',
  APPLY_NAME: 'full name',
  APPLY_PHONE: 'phone number',
  APPLY_EMAIL: 'email address',
  APPLY_CITY: 'living city (1. Faisalabad 2. Lahore 3. Islamabad)',
  APPLY_CV: 'CV/Resume attachment',
  APPLY_CONFIRM: 'confirmation (reply "yes" if the details above are correct)',
};

function guideBackToField(stage) {
  const fieldLabel = PENDING_FIELD_LABELS[stage];
  if (!fieldLabel) return `Reply "menu" for options.`;
  return `Also, could you share your ${fieldLabel} to continue your application?`;
}

// Used after a candidate has failed to provide a pending field a couple of
// times in a row - instead of mechanically repeating the exact same prompt,
// this reframes it around the actual goal so it reads as a real assistant
// rather than a script stuck in a loop.
function askForPendingFieldFirmly(stage) {
  const fieldLabel = PENDING_FIELD_LABELS[stage] || 'that detail';
  return `No worries! So I can schedule your interview, I just need your ${fieldLabel} - could you share that with me? 😊`;
}

module.exports = {
  mainMenu,
  contactHrAck,
  loopHandoffToHr,
  menuOptions,
  welcomeBackPrefix,
  rolesOpenIntro,
  askWhichRole,
  invalidRole,
  askNameForRole,
  askEmail,
  invalidEmail,
  invalidEmailStrayAt,
  askPhone,
  invalidPhone,
  askCity,
  invalidCity,
  askCv,
  invalidCv,
  cvUploadFailed,
  emailSkippedNudge,
  cvHardCopyNudge,
  declinedApplyAck,
  applicationConfirmation,
  confirmationSummary,
  askWhichFieldToChange,
  reAskName,
  reAskPhone,
  reAskEmail,
  reAskCity,
  interviewInvite,
  previewTemplate,
  candidateVars,
  DEFAULT_INTERVIEW_INVITE_TEMPLATE,
  rescheduleConfirmed,
  alreadyHasRecentInterview,
  rescheduleSundayClosed,
  rescheduleFirstSaturdayClosed,
  roleNotOpenInCity,
  cityNotHiring,
  pastInterviewOnFile,
  rescheduleDayFull,
  rescheduleNoApplication,
  questionForwardedToHr,
  askWhichOfficeLocation,
  officeLocationDetail,
  interviewResultPending,
  interviewResultPendingAnyOffice,
  officeTimings,
  basicSalaryAnswer,
  menuFooter,
  sorryCannotAnswer,
  frustrationAck,
  abusiveRedirect,
  alreadyAppliedNudge,
  guideBackToField,
  askForPendingFieldFirmly,
  PENDING_FIELD_LABELS,
};
