// Reasonable English + common Roman-Urdu profanity list for a fast local
// pre-check before falling back to the LLM tone classifier (see llm.js
// classifyTone). This list intentionally stays short and generic - it's a
// cheap first pass, not the final authority.
const BAD_WORDS = [
  'fuck', 'fucking', 'fucker', 'shit', 'bitch', 'asshole', 'bastard',
  'dick', 'piss', 'cunt', 'slut', 'whore', 'idiot', 'stupid', 'moron',
  'dumb', 'useless', 'nonsense', 'shut up', 'garbage', 'pathetic', 'worthless',
  'chutiya', 'harami', 'kutta', 'kamina', 'randi', 'bhenchod', 'madarchod',
  'gandu', 'lanat', 'saala',
];

const WORD_BOUNDARY_RE = new RegExp(`\\b(${BAD_WORDS.join('|')})\\b`, 'i');

function containsProfanity(text) {
  if (!text) return false;
  return WORD_BOUNDARY_RE.test(text);
}

module.exports = { containsProfanity };
