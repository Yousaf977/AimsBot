// routes/voiceCalls.js - The ONLY entry point the separate Interview
// Confirmation Voice Agent (aimstech-voice-receptionist, a Python project)
// talks to. Deliberately NOT mounted under /api/admin / adminAuth - this is
// machine-to-machine authentication (one shared secret, see services/
// voiceCalls.js getOrCreateVoiceAgentApiKey), not an HR user session - same
// shape as routes/tardySync.js's per-office key, just company-wide instead
// of per-office since voice calling isn't scoped by office the way
// attendance sync is. Self-contained alongside voiceCalls.js, per explicit
// instruction to keep this whole module separate from the existing bot.

const express = require('express');
const voiceCalls = require('../services/voiceCalls');

const router = express.Router();

function requireVoiceAgentKey(req, res, next) {
  const key = req.headers['x-voice-agent-key'];
  const realKey = voiceCalls.getOrCreateVoiceAgentApiKey();
  if (!key || key !== realKey) {
    return res.status(401).json({ error: 'Invalid or missing X-Voice-Agent-Key.' });
  }
  next();
}

router.use(requireVoiceAgentKey);

// Polled by the voice agent's scheduler (see aimstech-voice-receptionist's
// run_outbound_calls.py) every 15-30 minutes. Already fully filtered
// server-side (calling window, retry timing, attempt cap) - every candidate
// returned here is safe to call right now, no additional logic needed on
// the caller's side beyond actually placing the calls.
router.get('/due', (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 25, 100);
  res.json({ candidates: voiceCalls.getDueCandidates({ limit }) });
});

// Called once per finished call, reporting what happened. `outcome` must be
// one of voiceCalls.VALID_CALL_OUTCOMES; `notes` is free text (e.g. why they
// declined) - always accepted, never required. `requestedDateTime` is only
// meaningful alongside outcome=RESCHEDULE_REQUESTED - the day/time the voice
// agent confirmed with the candidate on the call (e.g. "Tuesday 6:00 PM" -
// see prompts.py's [RESCHEDULE_TO:...] tag on the Python side), resolved
// into a real slot by recordCallOutcome itself, never trusted as a literal
// date here.
router.get('/candidates/:candidateId', (req, res) => {
  const candidate = voiceCalls.getCandidate(req.params.candidateId);
  if (!candidate) return res.status(404).json({ error: 'Lead not found.' });
  res.json({ candidate });
});

router.get('/slots', (req, res) => {
  const { city, role, days } = req.query;
  if (!city) return res.status(400).json({ error: 'city is required.' });
  try {
    res.json(voiceCalls.getOpenInterviewDays(String(city), { role: role ? String(role) : undefined, days }));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/:candidateId/outcome', async (req, res) => {
  const { outcome, notes, requestedDateTime } = req.body || {};
  if (!outcome) {
    return res.status(400).json({ error: 'outcome is required.' });
  }
  try {
    const result = await voiceCalls.recordCallOutcome(req.params.candidateId, { outcome, notes, requestedDateTime });
    res.json({ ok: true, ...result });
  } catch (err) {
    const status = err.message === 'Lead not found.' ? 404 : 400;
    res.status(status).json({ error: err.message });
  }
});

module.exports = router;
