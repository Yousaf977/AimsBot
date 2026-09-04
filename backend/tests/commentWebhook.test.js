// Verifies Facebook `feed` and Instagram `comments` webhook change events
// are correctly parsed and routed through the real Express webhook route -
// end-to-end through services/commentHandling.js (only the lowest-level
// metaMessaging send calls are mocked), covering: real comment extraction,
// ignoring non-comment feed activity (likes, post edits) and comment
// edits/removals, and dedup against a redelivered event.

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-commentwebhook-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;
process.env.GROQ_API_KEY = '';

const express = require('express');
const { setConfig } = require('../src/db');
const metaMessaging = require('../src/services/metaMessaging');
const llm = require('../src/services/llm');
const webhookRouter = require('../src/routes/webhook');

const commentReplies = [];
const privateReplies = [];
metaMessaging.sendCommentReply = async (channel, commentId, text) => {
  commentReplies.push({ channel, commentId, text });
  return { id: 'mock' };
};
metaMessaging.sendPrivateReply = async (channel, commentId, text) => {
  privateReplies.push({ channel, commentId, text });
  return { message_id: 'mock' };
};
llm.answerFromKnowledgeBase = async () => 'NOT_RELEVANT'; // every comment here goes private, unless overridden per-test
metaMessaging.verifyConnection = async () => ({ ok: false }); // no live network call for the own-account fallback check

setConfig('verify_token', 'test-verify-token');
setConfig('comments_auto_reply_enabled', 'true'); // OFF by default in production - this file specifically tests the enabled path

const app = express();
app.use(express.json());
app.use('/api/webhook', webhookRouter);

let server;
let baseUrl;

test.before(async () => {
  server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  try {
    fs.unlinkSync(tmpDbPath);
    fs.unlinkSync(`${tmpDbPath}-wal`);
    fs.unlinkSync(`${tmpDbPath}-shm`);
  } catch {
    /* best effort cleanup */
  }
});

async function post(body) {
  const res = await fetch(`${baseUrl}/api/webhook/whatsapp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.status;
}

test('a real Facebook comment (feed change, verb=add) gets picked up and replied to', async () => {
  const before = privateReplies.length;
  const status = await post({
    object: 'page',
    entry: [
      {
        id: 'page123',
        changes: [
          {
            field: 'feed',
            value: {
              item: 'comment',
              verb: 'add',
              comment_id: 'fb_comment_1',
              post_id: 'post1',
              message: 'How do I apply for a job here?',
              from: { id: 'real_commenter_1', name: 'Some Candidate' },
            },
          },
        ],
      },
    ],
  });
  assert.equal(status, 200);
  await new Promise((r) => setTimeout(r, 50)); // handler runs async, fire-and-forget after the 200 ack
  assert.equal(privateReplies.length, before + 1);
  assert.equal(privateReplies[privateReplies.length - 1].commentId, 'fb_comment_1');
});

test('a real Instagram comment (comments change) gets picked up and replied to', async () => {
  const before = privateReplies.length;
  const status = await post({
    object: 'instagram',
    entry: [
      {
        id: 'ig_account_1',
        changes: [
          {
            field: 'comments',
            value: {
              id: 'ig_comment_1',
              text: 'Interested in applying!',
              from: { id: 'real_ig_commenter_1', username: 'someuser' },
              media: { id: 'media1' },
            },
          },
        ],
      },
    ],
  });
  assert.equal(status, 200);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(privateReplies.length, before + 1);
  assert.equal(privateReplies[privateReplies.length - 1].commentId, 'ig_comment_1');
});

test('a Facebook feed change that is NOT a new comment (a like, or a comment edit/removal) is ignored', async () => {
  const beforePublic = commentReplies.length;
  const beforePrivate = privateReplies.length;

  await post({
    object: 'page',
    entry: [{ id: 'page123', changes: [{ field: 'feed', value: { item: 'like', verb: 'add' } }] }],
  });
  await post({
    object: 'page',
    entry: [
      {
        id: 'page123',
        changes: [{ field: 'feed', value: { item: 'comment', verb: 'edited', comment_id: 'fb_edit_1', message: 'edited text' } }],
      },
    ],
  });
  await post({
    object: 'page',
    entry: [
      {
        id: 'page123',
        changes: [{ field: 'feed', value: { item: 'comment', verb: 'remove', comment_id: 'fb_remove_1' } }],
      },
    ],
  });
  await new Promise((r) => setTimeout(r, 50));

  assert.equal(commentReplies.length, beforePublic);
  assert.equal(privateReplies.length, beforePrivate);
});

test('a redelivered comment webhook event (same comment_id) only triggers one reply', async () => {
  const payload = {
    object: 'page',
    entry: [
      {
        id: 'page123',
        changes: [
          {
            field: 'feed',
            value: {
              item: 'comment',
              verb: 'add',
              comment_id: 'fb_comment_dedup_1',
              message: 'What are your working hours?',
              from: { id: 'real_commenter_2' },
            },
          },
        ],
      },
    ],
  };

  const before = privateReplies.length;
  await post(payload);
  await post(payload); // Meta redelivering the exact same event
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(privateReplies.length, before + 1, 'a redelivered comment event must not produce a second reply');
});
