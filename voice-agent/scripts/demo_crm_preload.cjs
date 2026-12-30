// Preloaded into the AIMSBOT CRM for demos: in-memory database, a few made-up candidates,
// a fixed voice-agent key, and Google Sheets switched off. Nothing touches real data.
const sqlite = require('node:sqlite');
const Real = sqlite.DatabaseSync;
sqlite.DatabaseSync = class extends Real { constructor(p, o) { super(':memory:', ...(o ? [o] : [])); } };

const B = process.env.AIMSBOT_BACKEND + '/src/';
const { db, setConfig } = require(B + 'db');
setConfig('voice_agent_api_key', process.env.DEMO_VOICE_KEY);

const now = Date.now();
const at = (days, h) => { const d = new Date(now + days * 864e5); d.setHours(h, 0, 0, 0); return d.getTime(); };
const people = [
  // id 1: no interview yet -> agent books one
  ['Ali Raza', '+923001110001', 'Faisalabad', null],
  // id 2: already booked -> agent confirms or reschedules
  ['Sana Malik', '+923001110002', 'Lahore', at(2, 18)],
  ['Hamza Iqbal', '+923001110003', 'Islamabad', null],
];
for (const [name, phone, city, iv] of people) {
  db.prepare(`INSERT INTO leads (phone, channel, name, living_city, source_office, job_applied_for, interview_date, created_at, updated_at)
              VALUES (?, 'whatsapp', ?, ?, ?, 'Business Sales Executive', ?, ?, ?)`).run(phone, name, city, city, iv, now, now);
}
console.log('[demo-crm] in-memory CRM with', people.length, 'demo candidates; Google Sheets off');
