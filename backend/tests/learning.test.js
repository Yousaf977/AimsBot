// Covers the "self-enhancing" knowledge gap loop: unanswered free-form
// questions get logged for admin review (not blind auto-training - see
// services/learning.js for why), noise from mistyped field values during
// validation retries is filtered out, and an admin-taught FAQ is answered
// directly next time without needing the LLM at all.

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-learning-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;
process.env.GROQ_API_KEY = ''; // exercise the real local keyword/FAQ path, no live API

const { db } = require('../src/db');
const whatsapp = require('../src/services/whatsapp');
const metaMessaging = require('../src/services/metaMessaging');
const googleSheets = require('../src/services/googleSheets');
const googleDrive = require('../src/services/googleDrive');
const learning = require('../src/services/learning');
const llm = require('../src/services/llm'); // NOT mocked here - testing the real implementation
const { handleIncomingMessage } = require('../src/conversation/flowEngine');

whatsapp.sendText = async () => ({ messages: [{ id: 'mock' }] });
metaMessaging.sendText = async () => ({ message_id: 'mock' });
metaMessaging.downloadAttachment = async () => ({ buffer: Buffer.from('fake'), mimeType: 'image/jpeg' });
googleSheets.upsertLeadRow = async () => ({ rowNumber: 1, updated: false });
googleDrive.uploadCv = async () => ({ fileId: 'mock', link: 'https://drive.google.com/mock' });

for (const city of ['Faisalabad', 'Lahore', 'Islamabad']) {
  db.prepare('UPDATE offices SET phone_number_id = ?, access_token = ? WHERE city = ?').run(
    `pnid-${city}`,
    `token-${city}`,
    city
  );
}

test.after(() => {
  try {
    fs.unlinkSync(tmpDbPath);
    fs.unlinkSync(`${tmpDbPath}-wal`);
    fs.unlinkSync(`${tmpDbPath}-shm`);
  } catch {
    /* best effort cleanup */
  }
});

test('a genuine unanswerable question gets logged for admin review', async () => {
  await handleIncomingMessage({
    channel: 'messenger',
    from: 'learner1',
    text: 'Do you provide accommodation for out-of-city employees?',
  });

  const open = learning.listUnanswered({ status: 'open' });
  assert.ok(open.some((q) => q.question.includes('accommodation')));
});

test('a mistyped field value during a validation retry is NOT logged as a question', async () => {
  const from = 'learner2';
  await handleIncomingMessage({ channel: 'messenger', from, text: 'hi' });
  await handleIncomingMessage({ channel: 'messenger', from, text: '1' }); // apply
  await handleIncomingMessage({ channel: 'messenger', from, text: 'Sara' }); // name
  await handleIncomingMessage({ channel: 'messenger', from, text: 'notaphone' }); // garbage phone -> retry

  const open = learning.listUnanswered({ status: 'open' });
  assert.ok(!open.some((q) => q.question === 'notaphone'));
});

test('logUnanswered caps question length - an oversized payload cannot bloat every /learning/unanswered response', () => {
  const huge = 'a'.repeat(4_000_000);
  learning.logUnanswered({ channel: 'instagram', contactId: 'instagram:hugepayload', question: huge });
  const entry = learning.listUnanswered({ status: 'open' }).find((q) => q.contact_id === 'instagram:hugepayload');
  assert.ok(entry);
  assert.ok(entry.question.length <= 2000, `expected a capped length, got ${entry.question.length}`);
});

test('admin adding a FAQ resolves the source question and answers it directly next time', async () => {
  learning.logUnanswered({ channel: 'whatsapp', contactId: '+923000000000', question: 'Do you hire part-time staff?' });
  const [entry] = learning.listUnanswered({ status: 'open' });
  assert.ok(entry);

  learning.addFaq({ question: 'Do you hire part-time staff?', answer: 'No, all our roles are full-time only.' });
  learning.resolveUnanswered(entry.id);

  const stillOpen = learning.listUnanswered({ status: 'open' });
  assert.ok(!stillOpen.some((q) => q.id === entry.id));

  const answer = await llm.answerFromKnowledgeBase('Do you hire part-time staff?', {});
  assert.equal(answer, 'No, all our roles are full-time only.');

  // A close paraphrase should still match via the word-overlap fallback.
  const paraphrased = await llm.answerFromKnowledgeBase('do you guys hire part-time staff', {});
  assert.equal(paraphrased, 'No, all our roles are full-time only.');
});

test('a shorter paraphrase ending right after a keyword still matches (punctuation must not break word matching)', async () => {
  learning.addFaq({
    question: 'Do you provide medical insurance for employees?',
    answer: 'Yes, all confirmed employees get medical insurance coverage after their probation period.',
  });

  const answer = await llm.answerFromKnowledgeBase('is there medical insurance?', {});
  assert.equal(answer, 'Yes, all confirmed employees get medical insurance coverage after their probation period.');
});

// --- Regression: a single shared generic word must not hijack an unrelated
// question (real production bug - a taught FAQ about a specific city was
// "matching" and overriding the answer for a question about a DIFFERENT
// city, purely because both mentioned the word "office") ---------------------

test('a taught FAQ does not hijack an unrelated question just because they share one common word', async () => {
  learning.addFaq({
    question: 'Is your office in Sargodha?',
    answer: 'No, we do not have an office in Sargodha.',
  });

  // Shares only the word "office" with the taught FAQ above - must NOT match.
  const answer = await llm.answerFromKnowledgeBase('is there an office in faisalabad', {});
  assert.notEqual(answer, 'No, we do not have an office in Sargodha.');
});

test('deleting a FAQ stops it from being auto-answered', async () => {
  const faq = learning.addFaq({ question: 'Is there a signing bonus?', answer: 'No signing bonus currently.' });
  assert.equal(await llm.answerFromKnowledgeBase('Is there a signing bonus?', {}), 'No signing bonus currently.');

  learning.deleteFaq(faq.id);
  assert.equal(await llm.answerFromKnowledgeBase('Is there a signing bonus?', {}), 'NOT_RELEVANT');
});
