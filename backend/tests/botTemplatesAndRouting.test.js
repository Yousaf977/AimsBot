// Regression tests for the Nov 2026 fixes:
//  - HR Contact Number edited in Company Info actually reaches candidates
//  - message templates scoped per office x per position (most specific wins)
//  - "I want to know minimum age to apply" is answered/forwarded, not
//    mistaken for an apply request
//  - per-city hiring on/off for each position
//  - "menu" mid-application, "correct my email" at confirmation
//  - reschedule picks the day asked for, not the one refused
//  - messages from the same contact are processed one at a time

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-tpl-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;
process.env.GROQ_API_KEY = '';

const { db } = require('../src/db');
const whatsapp = require('../src/services/whatsapp');
const googleSheets = require('../src/services/googleSheets');
const googleDrive = require('../src/services/googleDrive');
const llm = require('../src/services/llm');
const companyInfo = require('../src/services/companyInfo');
const messageTemplates = require('../src/services/messageTemplates');
const { handleIncomingMessage } = require('../src/conversation/flowEngine');
const { resolveRequestedWeekday } = require('../src/utils/dates');

const outbox = [];
whatsapp.sendText = async (office, to, body) => {
  outbox.push({ office, to, body });
  return { messages: [{ id: 'mock' }] };
};
whatsapp.sendInteractiveButtons = async (office, to, { body }) => {
  outbox.push({ office, to, body });
  return { messages: [{ id: 'mock' }] };
};
whatsapp.sendInteractiveList = async (office, to, { body }) => {
  outbox.push({ office, to, body });
  return { messages: [{ id: 'mock' }] };
};
whatsapp.downloadMedia = async () => ({ buffer: Buffer.from('x'), mimeType: 'application/pdf' });
googleSheets.upsertLeadRow = async () => ({ rowNumber: 2, updated: false });
googleDrive.uploadCv = async ({ filename }) => ({ fileId: 'f', link: `https://drive.google.com/mock/${filename}` });
llm.classifyTone = async () => ({ abusive: false });
// Real keyword fallback is exercised for requirement questions; everything
// else the bot doesn't know is NOT_RELEVANT.
const realAnswer = llm.answerFromKnowledgeBase;
llm.answerFromKnowledgeBase = async (q, k, opts) => realAnswer(q, k, opts);

for (const city of ['Faisalabad', 'Lahore', 'Islamabad']) {
  db.prepare('UPDATE offices SET phone_number_id = ?, access_token = ? WHERE city = ?').run(`pnid-${city}`, `token-${city}`, city);
}

const lastReply = () => outbox[outbox.length - 1]?.body || '';
const send = (officeCity, from, text, media = null) => handleIncomingMessage({ officeCity, from, text, media });

async function apply(officeCity, from, name, cityNum) {
  await send(officeCity, from, 'menu');
  await send(officeCity, from, '1');
  await send(officeCity, from, name);
  await send(officeCity, from, `${from}@example.com`);
  await send(officeCity, from, cityNum);
  await send(officeCity, from, null, { type: 'document', id: 'media-cv.pdf', filename: 'cv.pdf' });
  return send(officeCity, from, 'yes');
}

function withKnowledge(mutate) {
  const original = JSON.parse(JSON.stringify(companyInfo.getKnowledge()));
  const k = JSON.parse(JSON.stringify(original));
  mutate(k);
  companyInfo.updateKnowledge(k);
  return () => companyInfo.updateKnowledge(original);
}

test.after(() => {
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      fs.unlinkSync(`${tmpDbPath}${suffix}`);
    } catch {
      /* best effort */
    }
  }
});

test('the HR Contact Number edited in Company Info is what the interview invite sends (not a stale hidden value)', async () => {
  const restore = withKnowledge((k) => {
    k.offices.Islamabad.callNumber = '+92 371 9410840';
  });
  try {
    await apply('Islamabad', '923101000001', 'Number Test', '3');
    assert.match(lastReply(), /HR Contact Number: \+92 371 9410840/);
    assert.doesNotMatch(lastReply(), /\+92 329 0246789/);
  } finally {
    restore();
  }
});

test('templates: office+position beats office beats global; other offices keep the global wording', async () => {
  const role = companyInfo.getKnowledge().openRoles[0].title;
  messageTemplates.saveOverride({ key: 'interview_invite', city: '*', role: '*', body: 'GLOBAL {{name}} {{city}}' });
  messageTemplates.saveOverride({ key: 'interview_invite', city: 'Islamabad', role: '*', body: 'ISB-OFFICE {{name}}' });
  messageTemplates.saveOverride({ key: 'interview_invite', city: 'Islamabad', role, body: 'ISB-ROLE {{name}} {{role}} PKR {{salary}}' });
  try {
    await apply('Islamabad', '923101000002', 'Scoped One', '3');
    assert.match(lastReply(), new RegExp(`ISB-ROLE Scoped One ${role} PKR`));
    await apply('Lahore', '923101000003', 'Scoped Two', '2');
    assert.match(lastReply(), /GLOBAL Scoped Two Lahore/);

    messageTemplates.deleteOverride({ key: 'interview_invite', city: 'Islamabad', role });
    await apply('Islamabad', '923101000004', 'Scoped Three', '3');
    assert.match(lastReply(), /ISB-OFFICE Scoped Three/);
  } finally {
    db.prepare('DELETE FROM message_templates').run();
  }
});

test('template save: unknown placeholders are rejected and a stale editor gets a 409 instead of overwriting', () => {
  assert.throws(
    () => messageTemplates.saveOverride({ key: 'interview_invite', city: '*', role: '*', body: 'Hi {{nmae}}' }),
    (err) => err.status === 400 && /nmae/.test(err.message)
  );
  const first = messageTemplates.saveOverride({ key: 'interview_invite', city: 'Lahore', role: '*', body: 'v1 {{name}}', expectedUpdatedAt: null, updatedBy: 'hr1' });
  messageTemplates.saveOverride({ key: 'interview_invite', city: 'Lahore', role: '*', body: 'v2 {{name}}', expectedUpdatedAt: first.updatedAt, updatedBy: 'hr2' });
  assert.throws(
    () => messageTemplates.saveOverride({ key: 'interview_invite', city: 'Lahore', role: '*', body: 'v3', expectedUpdatedAt: first.updatedAt, updatedBy: 'hr1' }),
    (err) => err.status === 409
  );
  assert.equal(messageTemplates.getOverride('interview_invite', 'Lahore', '*').body, 'v2 {{name}}');
  db.prepare('DELETE FROM message_templates').run();
});

test('Company Info: a stale editor version is refused with 409, a current one saves', () => {
  const v = companyInfo.getKnowledge()._version;
  companyInfo.updateKnowledge({ website: 'a.example.com' }, { expectedVersion: v });
  assert.throws(() => companyInfo.updateKnowledge({ website: 'b.example.com' }, { expectedVersion: v }), (err) => err.status === 409);
  assert.equal(companyInfo.getKnowledge().website, 'a.example.com');
});

test('"I want to know minimum age to apply" from a scheduled candidate is forwarded to HR, not answered with the interview reminder', async () => {
  const from = '923101000010';
  await apply('Islamabad', from, 'Eligibility', '3');
  await send('Islamabad', from, 'I want to know minimum age to apply');
  assert.doesNotMatch(lastReply(), /already have a Walk-in Interview/);
  assert.match(lastReply(), /passed it to our HR team/);
  const convo = db.prepare('SELECT escalation_pending FROM conversations WHERE contact_id = ?').get('+923101000010');
  assert.equal(convo.escalation_pending, 1);
});

test('once HR enters hiring requirements in Company Info, the age question is answered from them', async () => {
  const restore = withKnowledge((k) => {
    k.hiringRequirements = 'Minimum age 18 years, Intermediate or above.';
  });
  try {
    await send('Lahore', '923101000011', 'menu');
    await send('Lahore', '923101000011', 'what is the minimum age to apply?');
    assert.match(lastReply(), /Minimum age 18 years/);
  } finally {
    restore();
  }
});

test('a position switched off for a city is not booked there - the candidate is offered what that city IS hiring for', async () => {
  const restore = withKnowledge((k) => {
    k.openRoles = [{ title: 'Business Sales Executive' }, { title: 'IT Support' }];
    k.offices.Lahore.roles = { 'IT Support': { hiring: false } };
  });
  try {
    const from = '923101000012';
    await send('Lahore', from, 'menu');
    await send('Lahore', from, '1');
    assert.match(lastReply(), /IT Support/);
    await send('Lahore', from, '2'); // IT Support
    await send('Lahore', from, 'City Test');
    await send('Lahore', from, 'citytest@example.com');
    await send('Lahore', from, '2'); // Lahore - not hiring IT Support
    assert.match(lastReply(), /not hiring for IT Support at our Lahore office/);
    await send('Lahore', from, '1'); // Business Sales Executive
    assert.match(lastReply(), /attach your CV/i);
  } finally {
    restore();
  }
});

test('"menu" mid-application returns to the menu instead of being saved as the name', async () => {
  const from = '923101000013';
  await send('Faisalabad', from, 'menu');
  await send('Faisalabad', from, '1');
  await send('Faisalabad', from, 'menu');
  assert.match(lastReply(), /Welcome to Aims Technologies/);
  const row = db.prepare('SELECT data FROM conversations WHERE contact_id = ?').get('+923101000013');
  assert.ok(!JSON.parse(row.data).name);
});

test('"correct my email please" at the confirmation step asks what to change instead of submitting', async () => {
  const from = '923101000014';
  await send('Faisalabad', from, 'menu');
  await send('Faisalabad', from, '1');
  await send('Faisalabad', from, 'Confirm Test');
  await send('Faisalabad', from, 'confirm@example.com');
  await send('Faisalabad', from, '1');
  await send('Faisalabad', from, null, { type: 'document', id: 'media-cv.pdf', filename: 'cv.pdf' });
  await send('Faisalabad', from, 'correct my email please');
  assert.match(lastReply(), /update your email/i);
  const lead = db.prepare('SELECT id FROM leads WHERE phone = ?').get('+923101000014');
  assert.equal(lead, undefined);
});

test('reschedule picks the day the candidate asked for, not the day they said they cannot make', () => {
  const r = resolveRequestedWeekday("I can't come on Monday, please move it to Thursday", new Date(2026, 10, 27));
  assert.equal(r.date.getDay(), 4);
  const r2 = resolveRequestedWeekday('reschedule the interview on monday', new Date(2026, 10, 27));
  assert.equal(r2.date.getDay(), 1);
});

test('HTTP: message-template endpoints (list, preview, save, conflict, delete) and company-info version conflict', async () => {
  process.env.ADMIN_USERNAME = 'admin';
  process.env.ADMIN_PASSWORD = 'tpl-test-pw';
  const express = require('express');
  const { adminAuth } = require('../src/routes/adminAuth');
  const adminRouter = require('../src/routes/admin');
  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminAuth, adminRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}/api/admin`;
  const auth = { Authorization: `Basic ${Buffer.from('admin:tpl-test-pw').toString('base64')}`, 'Content-Type': 'application/json' };
  const call = async (method, p, body) => {
    const res = await fetch(base + p, { method, headers: auth, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  try {
    const list = await call('GET', '/message-templates');
    assert.equal(list.status, 200);
    assert.ok(list.body.templates.some((t) => t.key === 'existing_interview_reminder'));
    assert.deepEqual(list.body.cities, ['Faisalabad', 'Lahore', 'Islamabad']);

    const prev = await call('POST', '/message-templates/preview', { key: 'interview_invite', city: 'Islamabad', role: '*', body: 'Call {{callNumber}} at {{address}}' });
    assert.equal(prev.status, 200);
    assert.match(prev.body.text, /^Call .+ at Plot # 81/);

    const saved = await call('PUT', '/message-templates/existing_interview_reminder', { city: 'Lahore', role: '*', body: 'LHR {{name}}', expectedUpdatedAt: null });
    assert.equal(saved.status, 200);
    const stale = await call('PUT', '/message-templates/existing_interview_reminder', { city: 'Lahore', role: '*', body: 'again', expectedUpdatedAt: null });
    assert.equal(stale.status, 409);
    const bad = await call('PUT', '/message-templates/interview_invite', { city: '*', role: '*', body: '{{typo}}' });
    assert.equal(bad.status, 400);
    const legacy = await call('GET', '/message-templates/interview-invite');
    assert.equal(legacy.status, 200);
    const del = await call('DELETE', '/message-templates/existing_interview_reminder?city=Lahore&role=*');
    assert.equal(del.status, 200);
    assert.equal(messageTemplates.getOverride('existing_interview_reminder', 'Lahore', '*'), null);

    const ci = await call('GET', '/company-info');
    const ok = await call('PUT', '/company-info', { ...ci.body, website: 'x.example.com' });
    assert.equal(ok.status, 200);
    const conflict = await call('PUT', '/company-info', { ...ci.body, website: 'y.example.com' });
    assert.equal(conflict.status, 409);
    const dup = await call('PUT', '/company-info', { ...ok.body, openRoles: [{ title: 'A' }, { title: 'a' }] });
    assert.equal(dup.status, 400);
  } finally {
    server.close();
  }
});

// --- Connect with HR / human takeover / understanding free wording ----------

const convoRow = (contactId) => db.prepare('SELECT * FROM conversations WHERE contact_id = ?').get(contactId);

test('WhatsApp menu has "Connect with HR"; Facebook/Instagram menus do not, and "5" there is not a handoff', async () => {
  await send('Lahore', '923102000001', 'hi');
  assert.match(lastReply(), /5️⃣ Connect with HR/);

  const metaMessaging = require('../src/services/metaMessaging');
  const metaOut = [];
  metaMessaging.sendText = async (channel, to, body) => {
    metaOut.push(body);
    return { message_id: 'm' };
  };
  metaMessaging.getProfile = async () => null;
  await handleIncomingMessage({ channel: 'instagram', from: 'ig-hr-1', text: 'hi' });
  assert.doesNotMatch(metaOut.at(-1), /Connect with HR/);
  assert.match(metaOut.at(-1), /Reply with 1, 2, 3, or 4/);
  await handleIncomingMessage({ channel: 'instagram', from: 'ig-hr-1', text: '5' });
  assert.equal(convoRow('instagram:ig-hr-1').human_takeover, 0);
});

test('"Connect with HR" hands the chat to HR: one ack, flagged unread, and the bot never replies there again', async () => {
  const from = '923102000002';
  await send('Islamabad', from, 'hi');
  await send('Islamabad', from, '5');
  assert.match(lastReply(), /notified our HR team/);
  let row = convoRow('+923102000002');
  assert.equal(row.human_takeover, 1);
  assert.equal(row.escalation_pending, 1);
  assert.equal(row.unread, 1);

  const before = outbox.length;
  await send('Islamabad', from, 'hello?');
  await send('Islamabad', from, '1');
  assert.equal(outbox.length, before, 'the bot must stay silent after the handoff');
  row = convoRow('+923102000002');
  assert.equal(row.unread, 1);
});

test('asking for HR in their own words, even mid-application, also hands over (WhatsApp)', async () => {
  const from = '923102000003';
  await send('Lahore', from, 'menu');
  await send('Lahore', from, '1');
  await send('Lahore', from, 'I want to talk to HR please');
  assert.equal(convoRow('+923102000003').human_takeover, 1);
  assert.match(lastReply(), /notified our HR team/);
});

test('a manual HR reply from the inbox switches the bot off for that number', async () => {
  const conversationsAdmin = require('../src/services/conversationsAdmin');
  const from = '923102000004';
  await send('Faisalabad', from, 'hi');
  await conversationsAdmin.sendHumanReply('+923102000004', 'Faisalabad', 'Hi, this is HR.');
  assert.equal(convoRow('+923102000004').human_takeover, 1);
  const before = outbox.length;
  await send('Faisalabad', from, 'ok thanks');
  assert.equal(outbox.length, before, 'no bot reply after a human replied');
});

test('a bot save that was already in flight never undoes HR switching the bot off', () => {
  const { loadOrCreate, save } = require('../src/conversation/state');
  const { conversation } = loadOrCreate('+923102000005', 'whatsapp', 'Lahore');
  db.prepare('UPDATE conversations SET human_takeover = 1 WHERE contact_id = ?').run('+923102000005');
  save(conversation); // stale copy still has human_takeover = 0
  assert.equal(convoRow('+923102000005').human_takeover, 1);
});

test('after 3 failed tries at the same question the bot hands over instead of repeating it', async () => {
  const from = '923102000006';
  await send('Lahore', from, 'menu');
  await send('Lahore', from, '1');
  await send('Lahore', from, 'Loop Person');
  await send('Lahore', from, 'loop@example.com');
  await send('Lahore', from, 'xyz');
  await send('Lahore', from, 'abc');
  await send('Lahore', from, 'qwe');
  assert.match(lastReply(), /passed your chat to our HR team/);
  assert.equal(convoRow('+923102000006').human_takeover, 1);
});

test('"My name is Angelica" / "mera naam Ali Khan hai" save just the name', async () => {
  for (const [i, [text, expected]] of [['My name is Angelica', 'Angelica'], ['mera naam Ali Khan hai', 'Ali Khan']].entries()) {
    const from = `92310200010${i}`;
    await send('Lahore', from, 'menu');
    await send('Lahore', from, '1');
    await send('Lahore', from, text);
    assert.equal(JSON.parse(convoRow(`+${from}`).data).name, expected);
  }
});

test('free wording the rules miss is understood through the interpreter ("main pindi se hun" -> Islamabad)', async () => {
  const original = llm.interpretReply;
  llm.interpretReply = async (stage, text) =>
    stage === 'APPLY_CITY' && /pindi/.test(text) ? { intent: 'answer', value: 'Islamabad', field: '' } : null;
  try {
    const from = '923102000007';
    await send('Islamabad', from, 'menu');
    await send('Islamabad', from, '1');
    await send('Islamabad', from, 'Pindi Person');
    await send('Islamabad', from, 'pindi@example.com');
    await send('Islamabad', from, 'main pindi se hun');
    assert.equal(JSON.parse(convoRow('+923102000007').data).livingCity, 'Islamabad');
    assert.match(lastReply(), /attach your CV/i);
  } finally {
    llm.interpretReply = original;
  }
});

test("learning: HR's manual answer to a question the bot couldn't answer is attached as a suggestion", async () => {
  const conversationsAdmin = require('../src/services/conversationsAdmin');
  const learning = require('../src/services/learning');
  const from = '923102000008';
  await apply('Lahore', from, 'Learner', '2');
  await send('Lahore', from, 'can I bring my younger brother along with me?');
  assert.match(lastReply(), /passed it to our HR team/);
  await conversationsAdmin.sendHumanReply('+923102000008', 'Lahore', 'Yes, we also have a night shift from 9 PM.');
  const q = learning.listUnanswered().find((r) => r.contact_id === '+923102000008');
  assert.ok(q, 'the question was logged');
  assert.equal(q.suggested_answer, 'Yes, we also have a night shift from 9 PM.');
});

test('main menu wording is editable per office and must keep {{options}}', async () => {
  assert.throws(
    () => messageTemplates.saveOverride({ key: 'main_menu', city: 'Lahore', role: '*', body: 'Hello from Lahore' }),
    (err) => err.status === 400
  );
  messageTemplates.saveOverride({ key: 'main_menu', city: 'Lahore', role: '*', body: 'LAHORE GREETING\n\n{{options}}' });
  try {
    await send('Lahore', '923102000009', 'hi');
    assert.match(lastReply(), /LAHORE GREETING/);
    assert.match(lastReply(), /Connect with HR/);
    await send('Faisalabad', '923102000010', 'hi');
    assert.match(lastReply(), /Welcome to Aims Technologies/);
  } finally {
    db.prepare('DELETE FROM message_templates').run();
  }
});

test('a message HR types on the WhatsApp Business phone app (coexistence echo) switches the bot off for that chat', async () => {
  const express = require('express');
  const webhookRouter = require('../src/routes/webhook');
  const app = express();
  app.use(express.json());
  app.use('/api/webhook', webhookRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  try {
    await send('Lahore', '923102000011', 'hi');
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/webhook/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        object: 'whatsapp_business_account',
        entry: [{ changes: [{ field: 'smb_message_echoes', value: { metadata: { phone_number_id: 'pnid-Lahore' }, message_echoes: [{ id: 'echo-1', to: '923102000011', type: 'text', text: { body: 'HR here' } }] } }] }],
      }),
    });
    assert.equal(res.status, 200);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(convoRow('+923102000011').human_takeover, 1);
  } finally {
    server.close();
  }
});

test('"mera interview kab hai" is answered from the candidate\'s own booking, not guessed by the AI', async () => {
  const from = '923102000012';
  await apply('Lahore', from, 'Date Asker', '2');
  const lead = db.prepare('SELECT interview_date FROM leads WHERE phone = ?').get('+923102000012');
  await send('Lahore', from, 'mera interview kab hai?');
  assert.match(lastReply(), /Your Walk-in Interview is scheduled for/);
  const { formatInterviewDate } = require('../src/utils/dates');
  assert.ok(lastReply().includes(formatInterviewDate(new Date(lead.interview_date))));
});

test('two messages from the same contact arriving together are processed in order, not in parallel', async () => {
  const from = '923101000015';
  await send('Lahore', from, 'menu');
  await Promise.all([send('Lahore', from, '1'), send('Lahore', from, 'Parallel Person')]);
  const row = db.prepare('SELECT stage, data FROM conversations WHERE contact_id = ?').get('+923101000015');
  assert.equal(JSON.parse(row.data).name, 'Parallel Person');
  assert.equal(row.stage, 'APPLY_EMAIL');
});
