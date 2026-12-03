// Admin-editable bot message templates (Admin Settings -> Message Templates).
//
// Every template can be customised at 4 levels - the most specific one that
// exists wins when the bot sends the message:
//
//   1. This office + this position   (e.g. Islamabad / Business Sales Executive)
//   2. This office, any position     (e.g. Islamabad / *)
//   3. Any office, this position     (e.g. * / Business Sales Executive)
//   4. All offices, all positions    (* / *)
//   5. Built-in default below        (nothing customised yet)
//
// So HR can change the wording for just one city or just one job without
// touching code, and every other office/position keeps its own wording.
// {{placeholders}} are filled in per candidate at send time from Company Info
// (address, HR contact number, salary, shift hours...), so updating Company
// Info automatically updates every message that uses those placeholders.

const { db, getConfig } = require('../db');

const ANY = '*';

const DEFAULT_INTERVIEW_INVITE = `Dear {{name}}!

Thank you for showing interest! You're invited for a Walk-in Interview on *{{date}}*, between {{interviewWindow}} (Monday to Saturday).
Our offered shift timings are: {{shiftHours}} (including multiple short breaks).

UK outbound campaign B2B — good English communication is required.

*Kindly come in professional attire.*

Address: {{address}}{{locationLine}}

Website: {{website}}
Office Landline: {{landline}} (Call during office hours: {{shiftHours}})
HR Contact Number: {{callNumber}}

HR Department
Aims Technologies`;

const DEFAULT_EXISTING_INTERVIEW_REMINDER = `Hi {{name}}! You already have a Walk-in Interview on file for *{{date}}*, between {{interviewWindow}} (Monday to Saturday) - no need to reapply.

Address: {{address}}{{locationLine}}

Website: {{website}}
Office Landline: {{landline}} (Call during office hours: {{shiftHours}})
HR Contact Number: {{callNumber}}

If you need to reschedule, just let us know your preferred day and time.`;

const DEFAULT_RESCHEDULE_CONFIRMED = `No problem! Here's your updated interview schedule:

{{interviewInvite}}`;

const DEFAULT_APPLICATION_CONFIRMATION = `Thank you, {{name}}! ✅ Your application has been received and forwarded to our {{city}} team.
{{contactLine}} Reply "menu" if you need anything else.`;

// Placeholders every candidate-facing template can use (filled in by
// conversation/messages.js candidateVars).
const COMMON_PLACEHOLDERS = [
  { key: 'name', desc: "Candidate's name" },
  { key: 'role', desc: 'Position applied for' },
  { key: 'city', desc: 'Office city' },
  { key: 'date', desc: 'Interview date' },
  { key: 'interviewWindow', desc: 'Interview timing (office/position)' },
  { key: 'shiftHours', desc: 'Shift / working hours (office/position)' },
  { key: 'salary', desc: 'Basic salary (office/position)' },
  { key: 'jobDetails', desc: 'Job details / campaign (office/position)' },
  { key: 'requirements', desc: 'Requirements / eligibility (office/position)' },
  { key: 'address', desc: 'Office address' },
  { key: 'mapsLink', desc: 'Google Maps link' },
  { key: 'locationLine', desc: '"Location: <maps link>" line (blank if no link)' },
  { key: 'landline', desc: 'Office landline' },
  { key: 'callNumber', desc: 'HR contact number' },
  { key: 'whatsapp', desc: 'Office WhatsApp number' },
  { key: 'email', desc: 'Office email' },
  { key: 'website', desc: 'Company website' },
];

// First message (main menu). {{options}} is the numbered option list, built
// by code per channel - "Connect with HR" is only on WhatsApp.
const DEFAULT_MAIN_MENU = `[Aims Bot] 🤖

Welcome to Aims Technologies! 👋 How may I help you today?

{{options}}`;

const DEFAULT_HR_HANDOFF = `Thanks for reaching out! 🙏 I've notified our HR team and someone will reply to you here shortly.`;

const TEMPLATE_DEFS = {
  main_menu: {
    label: 'Main Menu (first message)',
    description:
      'The first message a candidate gets (and whenever they type "hi"/"menu"). {{options}} is the numbered option list - on WhatsApp it includes "Connect with HR"; on Facebook/Instagram it does not.',
    default: DEFAULT_MAIN_MENU,
    placeholders: [
      { key: 'options', desc: 'The numbered menu options (required)' },
      { key: 'city', desc: 'Office the candidate messaged (WhatsApp)' },
    ],
    required: ['options'],
    roleScoped: false,
  },
  hr_handoff: {
    label: 'Connect with HR (WhatsApp)',
    description:
      'Sent once when a WhatsApp candidate picks "Connect with HR" (or asks for a human). After this the bot never replies in that chat again until HR turns the bot back on from the inbox.',
    default: DEFAULT_HR_HANDOFF,
    placeholders: [
      { key: 'city', desc: 'Office the candidate messaged' },
      { key: 'callNumber', desc: 'HR contact number' },
      { key: 'landline', desc: 'Office landline' },
    ],
    roleScoped: false,
  },
  interview_invite: {
    label: 'Walk-in Interview Invite',
    description: "Sent the moment a candidate confirms their details and their interview gets scheduled.",
    default: DEFAULT_INTERVIEW_INVITE,
    placeholders: COMMON_PLACEHOLDERS,
  },
  existing_interview_reminder: {
    label: 'Already Scheduled Reminder',
    description:
      'Sent to a candidate who already has an interview on file (within 20 days) and applies again for the same city.',
    default: DEFAULT_EXISTING_INTERVIEW_REMINDER,
    placeholders: COMMON_PLACEHOLDERS,
  },
  reschedule_confirmed: {
    label: 'Reschedule Confirmation',
    description: 'Sent when a scheduled candidate asks to move their interview to another day.',
    default: DEFAULT_RESCHEDULE_CONFIRMED,
    placeholders: [
      ...COMMON_PLACEHOLDERS,
      { key: 'interviewInvite', desc: 'The full Interview Invite message for the new date' },
    ],
  },
  application_confirmation: {
    label: 'Application Received',
    description: 'Sent right before the interview invite, confirming the application was received.',
    default: DEFAULT_APPLICATION_CONFIRMATION,
    placeholders: [
      ...COMMON_PLACEHOLDERS,
      { key: 'contactLine', desc: '"Our HR team will contact you on this number" line (channel-aware)' },
    ],
  },
};

const MAX_TEMPLATE_LENGTH = 4000; // WhatsApp text message hard limit is 4096

function isKnownKey(key) {
  return Object.prototype.hasOwnProperty.call(TEMPLATE_DEFS, key);
}

function normScope(v) {
  const s = typeof v === 'string' ? v.trim() : '';
  return s || ANY;
}

// Most-specific-wins lookup. Returns { body, city, role, source } where
// source is 'custom' or 'default'.
function resolveTemplate(key, city, role) {
  const def = TEMPLATE_DEFS[key];
  if (!def) throw new Error(`Unknown template key: ${key}`);
  const c = normScope(city);
  const r = normScope(role);

  const rows = db
    .prepare(
      `SELECT city, role, body FROM message_templates
       WHERE template_key = ? AND city IN (?, '*') AND role IN (?, '*')`
    )
    .all(key, c, r);

  const rank = (row) => (row.city !== ANY ? 0 : 2) + (row.role !== ANY ? 0 : 1);
  rows.sort((a, b) => rank(a) - rank(b));
  if (rows.length) return { body: rows[0].body, city: rows[0].city, role: rows[0].role, source: 'custom' };

  // Backward compatibility: a legacy global invite stored in `config`
  // (normally migrated into the table on boot - see db/index.js).
  if (key === 'interview_invite') {
    const legacy = getConfig('interview_invite_template', null);
    if (typeof legacy === 'string' && legacy.trim()) return { body: legacy, city: ANY, role: ANY, source: 'custom' };
  }
  return { body: def.default, city: ANY, role: ANY, source: 'default' };
}

function render(template, vars) {
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => (vars[k] != null ? String(vars[k]) : ''));
}

function renderTemplate(key, { city, role, vars }) {
  return render(resolveTemplate(key, city, role).body, vars || {});
}

function unknownPlaceholders(key, body) {
  const allowed = new Set(TEMPLATE_DEFS[key].placeholders.map((p) => p.key));
  const found = [...body.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1]);
  return [...new Set(found.filter((p) => !allowed.has(p)))];
}

function listOverrides() {
  return db
    .prepare('SELECT template_key, city, role, body, updated_at, updated_by FROM message_templates ORDER BY template_key, city, role')
    .all()
    .map((r) => ({
      key: r.template_key,
      city: r.city,
      role: r.role,
      body: r.body,
      updatedAt: r.updated_at,
      updatedBy: r.updated_by,
    }));
}

function getOverride(key, city, role) {
  const row = db
    .prepare('SELECT body, updated_at, updated_by FROM message_templates WHERE template_key = ? AND city = ? AND role = ?')
    .get(key, normScope(city), normScope(role));
  return row ? { body: row.body, updatedAt: row.updated_at, updatedBy: row.updated_by } : null;
}

class TemplateError extends Error {
  constructor(message, status = 400, extra = {}) {
    super(message);
    this.status = status;
    Object.assign(this, extra);
  }
}

// `expectedUpdatedAt`: the updatedAt the editor loaded (null = it believed no
// custom version existed). If someone else saved this same scope in the
// meantime, the save is refused with 409 instead of silently overwriting
// their work - the UI then shows the newer version.
function saveOverride({ key, city, role, body, expectedUpdatedAt, updatedBy }) {
  if (!isKnownKey(key)) throw new TemplateError('Unknown template.');
  if (typeof body !== 'string' || !body.trim()) throw new TemplateError('Template text cannot be empty.');
  if (body.length > MAX_TEMPLATE_LENGTH) {
    throw new TemplateError(`Template is too long (${body.length} characters, max ${MAX_TEMPLATE_LENGTH}).`);
  }
  const unknown = unknownPlaceholders(key, body);
  if (unknown.length) {
    throw new TemplateError(`Unknown placeholder(s): ${unknown.map((u) => `{{${u}}}`).join(', ')}. Check the spelling.`);
  }
  const missing = (TEMPLATE_DEFS[key].required || []).filter((p) => !new RegExp(`\\{\\{\\s*${p}\\s*\\}\\}`).test(body));
  if (missing.length) {
    throw new TemplateError(`This message must keep ${missing.map((p) => `{{${p}}}`).join(', ')} - otherwise candidates won't see the options.`);
  }
  const c = normScope(city);
  // Office-only messages (main menu, HR handoff) are never position-specific.
  const r = TEMPLATE_DEFS[key].roleScoped === false ? ANY : normScope(role);
  const current = getOverride(key, c, r);
  if (expectedUpdatedAt !== undefined) {
    const currentStamp = current ? current.updatedAt : null;
    if ((expectedUpdatedAt ?? null) !== currentStamp) {
      throw new TemplateError(
        `${current?.updatedBy || 'Another user'} changed this template while you were editing it. Your text was not saved - review the latest version and save again.`,
        409,
        { current }
      );
    }
  }
  // Guarantee a strictly increasing stamp even for two saves in the same ms.
  const now = Math.max(Date.now(), (current?.updatedAt || 0) + 1);
  db.prepare(
    `INSERT INTO message_templates (template_key, city, role, body, updated_at, updated_by)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(template_key, city, role) DO UPDATE SET
       body = excluded.body, updated_at = excluded.updated_at, updated_by = excluded.updated_by`
  ).run(key, c, r, body, now, updatedBy || null);
  if (key === 'interview_invite' && c === ANY && r === ANY) {
    db.prepare("DELETE FROM config WHERE key = 'interview_invite_template'").run();
  }
  return getOverride(key, c, r);
}

function deleteOverride({ key, city, role }) {
  if (!isKnownKey(key)) throw new TemplateError('Unknown template.');
  const c = normScope(city);
  const r = normScope(role);
  db.prepare('DELETE FROM message_templates WHERE template_key = ? AND city = ? AND role = ?').run(key, c, r);
  if (key === 'interview_invite' && c === ANY && r === ANY) {
    db.prepare("DELETE FROM config WHERE key = 'interview_invite_template'").run();
  }
}

// Called when a position is renamed in Company Info, so position-specific
// templates follow the role instead of silently going orphaned.
function renameRole(oldTitle, newTitle) {
  if (!oldTitle || !newTitle || oldTitle === newTitle) return;
  db.prepare(
    `UPDATE OR IGNORE message_templates SET role = ? WHERE role = ?`
  ).run(newTitle, oldTitle);
}

function definitions() {
  return Object.entries(TEMPLATE_DEFS).map(([key, d]) => ({
    key,
    label: d.label,
    description: d.description,
    default: d.default,
    placeholders: d.placeholders,
    roleScoped: d.roleScoped !== false,
  }));
}

module.exports = {
  ANY,
  TEMPLATE_DEFS,
  DEFAULT_INTERVIEW_INVITE,
  TemplateError,
  isKnownKey,
  resolveTemplate,
  renderTemplate,
  render,
  listOverrides,
  getOverride,
  saveOverride,
  deleteOverride,
  renameRole,
  definitions,
};
