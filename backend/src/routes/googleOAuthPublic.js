const express = require('express');
const googleOAuth = require('../services/googleOAuth');

const router = express.Router();

// Google redirects the ADMIN'S BROWSER here directly after consent - this
// request carries no Basic Auth header (it's a top-level navigation from
// accounts.google.com, not a fetch() call from our own frontend), so this
// route intentionally lives outside the /api/admin auth-protected router.
// The random `state` nonce (set in googleOAuth.generateAuthUrl, which IS
// behind admin auth) is the only thing standing in for a session check here.
router.get('/callback', async (req, res) => {
  const { code, state, error } = req.query;
  const frontendUrl = process.env.FRONTEND_URL || '';

  function redirectWithStatus(status, message) {
    const target = `${frontendUrl}/?google_oauth=${status}${message ? `&google_oauth_message=${encodeURIComponent(message)}` : ''}`;
    res.redirect(target);
  }

  if (error) return redirectWithStatus('error', String(error));
  if (!code || !state || !googleOAuth.verifyState(state)) {
    return redirectWithStatus('error', 'Invalid or expired sign-in attempt. Please try again.');
  }

  try {
    await googleOAuth.exchangeCodeForTokens(code);
    return redirectWithStatus('success');
  } catch (err) {
    console.error('[google-oauth] Token exchange failed:', err.message);
    return redirectWithStatus('error', err.message);
  }
});

module.exports = router;
