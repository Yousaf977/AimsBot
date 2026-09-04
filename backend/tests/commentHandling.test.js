// Covers services/commentHandling.js - the decision logic for a public
// Facebook/Instagram POST COMMENT (as opposed to a DM): a plain FAQ
// answerable from the public knowledge base gets a public reply right there
// in the comments; anything that needs privacy (an apply/job request, or a
// question the public facts can't answer) gets a private reply instead,
// which is meant to open a real DM. Also covers the safety mechanisms added
// after a REAL production incident (the bot replying to its own comments in
// a rapid, escalating loop - ~10 public replies on a real post before the
// process happened to crash): the master on/off switch (default OFF), the
// own-account guard checked against both the stored config id AND a live
// Graph API id, and the circuit breaker that hard-caps total replies
// regardless of why a loop might be happening.

const path = require('path');
const fs = require('fs');
const os = require('os');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmpDbPath = path.join(os.tmpdir(), `aimsbot-test-commenthandling-${Date.now()}.db`);
process.env.AIMSBOT_DB_PATH = tmpDbPath;
process.env.GROQ_API_KEY = ''; // exercise the real local keyword/FAQ path, no live API

const { setConfig, getConfig } = require('../src/db');
const metaMessaging = require('../src/services/metaMessaging');

setConfig('messenger_page_id', 'page-own-id');
setConfig('instagram_business_account_id', 'ig-own-id');
setConfig('comments_auto_reply_enabled', 'true');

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
// Never let the own-id-resolution fallback make a real network call in tests.
metaMessaging.verifyConnection = async () => ({ ok: false });

const commentHandling = require('../src/services/commentHandling');

test.after(() => {
  try {
    fs.unlinkSync(tmpDbPath);
    fs.unlinkSync(`${tmpDbPath}-wal`);
    fs.unlinkSync(`${tmpDbPath}-shm`);
  } catch {
    /* best effort cleanup */
  }
});

test('a plain FAQ question gets a PUBLIC reply, not a private one', async () => {
  const before = commentReplies.length;
  await commentHandling.handleIncomingComment({
    channel: 'instagram',
    commentId: 'c1',
    fromId: 'candidate1',
    text: 'What are your working hours?',
  });
  assert.equal(commentReplies.length, before + 1);
  assert.equal(privateReplies.length, 0);
  assert.equal(commentReplies[commentReplies.length - 1].commentId, 'c1');
  assert.match(commentReplies[commentReplies.length - 1].text, /working hours/i);
});

test('a comment expressing interest in applying/a job ALWAYS gets a private reply, even if part of it is FAQ-answerable', async () => {
  const beforePublic = commentReplies.length;
  const beforePrivate = privateReplies.length;
  await commentHandling.handleIncomingComment({
    channel: 'messenger',
    commentId: 'c2',
    fromId: 'candidate2',
    text: 'How can I apply for a job here? What are the working hours too?',
  });
  assert.equal(commentReplies.length, beforePublic); // no new public reply
  assert.equal(privateReplies.length, beforePrivate + 1);
  assert.equal(privateReplies[privateReplies.length - 1].commentId, 'c2');
  assert.match(privateReplies[privateReplies.length - 1].text, /Welcome to Aims Technologies/);
});

test('a question the public knowledge base cannot answer gets a private reply instead of no reply at all', async () => {
  const beforePrivate = privateReplies.length;
  await commentHandling.handleIncomingComment({
    channel: 'instagram',
    commentId: 'c3',
    fromId: 'candidate3',
    text: 'Why does asdkjaslkdj not answerable from any public fact?', // a genuine question (has "?"/"why") the knowledge base still can't answer
  });
  assert.equal(privateReplies.length, beforePrivate + 1);
  assert.equal(privateReplies[privateReplies.length - 1].commentId, 'c3');
});

test('the bot never replies to its own comment, checked against the stored config id (infinite-loop guard)', async () => {
  const beforePublic = commentReplies.length;
  const beforePrivate = privateReplies.length;
  await commentHandling.handleIncomingComment({
    channel: 'messenger',
    commentId: 'c4',
    fromId: 'page-own-id',
    text: 'What are your working hours?',
  });
  await commentHandling.handleIncomingComment({
    channel: 'instagram',
    commentId: 'c5',
    fromId: 'ig-own-id',
    text: 'What are your working hours?',
  });
  assert.equal(commentReplies.length, beforePublic);
  assert.equal(privateReplies.length, beforePrivate);
});

test('the own-account guard ALSO checks a live-fetched Graph API id, not just the stored config value - a stale/wrong config must not let a self-reply loop slip through', async () => {
  const originalVerify = metaMessaging.verifyConnection;
  metaMessaging.verifyConnection = async (channel) => ({ ok: true, id: channel === 'instagram' ? 'live-ig-id-999' : 'live-page-id-999' });

  try {
    const beforePublic = commentReplies.length;
    const beforePrivate = privateReplies.length;
    await commentHandling.handleIncomingComment({
      channel: 'instagram',
      commentId: 'c-live-id-test',
      fromId: 'live-ig-id-999', // NOT the stored config id, only known via the live check
      text: 'What are your working hours?',
    });
    assert.equal(commentReplies.length, beforePublic, 'must not reply - this id matches the LIVE Graph API id even though it differs from the stored config');
    assert.equal(privateReplies.length, beforePrivate);
  } finally {
    metaMessaging.verifyConnection = originalVerify;
  }
});

test('a plain compliment/reaction gets NO reply at all - only genuine questions/apply requests are answered', async () => {
  const beforePublic = commentReplies.length;
  const beforePrivate = privateReplies.length;
  for (const text of ['Nice post!', '🔥🔥🔥', 'Great team, love this', 'Masha Allah', 'Amazing work everyone']) {
    await commentHandling.handleIncomingComment({ channel: 'instagram', commentId: `compliment-${text}`, fromId: 'candidate-x', text });
  }
  assert.equal(commentReplies.length, beforePublic);
  assert.equal(privateReplies.length, beforePrivate);
});

test('a genuine question still gets answered even when phrased casually or in Roman Urdu, distinguishing it from a compliment', async () => {
  const beforePublic = commentReplies.length;
  const beforePrivate = privateReplies.length;
  await commentHandling.handleIncomingComment({
    channel: 'instagram',
    commentId: 'c-romanurdu-1',
    fromId: 'candidate-y',
    text: 'yahan job kaise milegi',
  });
  // Must be routed through to an actual reply (public or private, depending
  // on the apply-intent/FAQ match) - NOT silently skipped like a compliment.
  assert.equal(commentReplies.length + privateReplies.length, beforePublic + beforePrivate + 1);
});

test('an empty or missing comment id/text is silently ignored, not an error', async () => {
  const beforePublic = commentReplies.length;
  const beforePrivate = privateReplies.length;
  await commentHandling.handleIncomingComment({ channel: 'messenger', commentId: null, fromId: 'x', text: 'hi' });
  await commentHandling.handleIncomingComment({ channel: 'messenger', commentId: 'c6', fromId: 'x', text: '' });
  await commentHandling.handleIncomingComment({ channel: 'messenger', commentId: 'c7', fromId: 'x', text: '   ' });
  assert.equal(commentReplies.length, beforePublic);
  assert.equal(privateReplies.length, beforePrivate);
});

test('with the master switch OFF (the real default), no reply is ever sent, even for an otherwise-answerable comment', async () => {
  setConfig('comments_auto_reply_enabled', 'false');
  try {
    const beforePublic = commentReplies.length;
    const beforePrivate = privateReplies.length;
    await commentHandling.handleIncomingComment({
      channel: 'instagram',
      commentId: 'c-disabled-1',
      fromId: 'candidate-disabled',
      text: 'What are your working hours?',
    });
    assert.equal(commentReplies.length, beforePublic);
    assert.equal(privateReplies.length, beforePrivate);
  } finally {
    setConfig('comments_auto_reply_enabled', 'true');
  }
});

test('the circuit breaker hard-caps total replies within its window and flips the master switch back off - the real fix for the production loop incident', async () => {
  // Fresh, isolated window: use a batch of otherwise-legitimate, DIFFERENT
  // comments (simulating what an unbounded reply-to-reply loop looks like
  // from this function's point of view - each one IS a distinct comment id).
  for (let i = 0; i < 5; i++) {
    await commentHandling.handleIncomingComment({
      channel: 'instagram',
      commentId: `breaker-${i}`,
      fromId: `candidate-breaker-${i}`,
      text: 'What are your working hours?',
    });
  }
  const repliesAfterFive = commentReplies.filter((r) => r.commentId.startsWith('breaker-')).length;
  assert.ok(repliesAfterFive <= 5, 'no more than the configured max should have gone out');

  // The master switch must now be OFF - a human has to look at this before
  // any more automated replies go out, restart or not. getConfig JSON.parses
  // whatever's stored, so this reads back as the boolean false, not 'false'.
  assert.equal(getConfig('comments_auto_reply_enabled', false), false);

  // And with it off, a brand new comment gets no reply at all.
  const before = commentReplies.length;
  await commentHandling.handleIncomingComment({
    channel: 'instagram',
    commentId: 'breaker-after-trip',
    fromId: 'someone-else',
    text: 'What are your working hours?',
  });
  assert.equal(commentReplies.length, before);

  setConfig('comments_auto_reply_enabled', 'true'); // restore for any tests that might run after this one
});
