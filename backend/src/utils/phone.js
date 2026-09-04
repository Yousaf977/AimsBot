// Normalizes any WhatsApp `wa_id` / `from` value into the canonical
// +92XXXXXXXXXX format so it can be used as a stable unique candidate key
// across conversation state, duplicate detection, and Sheet rows.
//
// Handles the prefixes Meta/candidates commonly send: 0092..., 92...,
// 0300..., +92300..., with stray spaces/dashes/parens stripped first.
function normalizePakistaniPhone(raw) {
  if (!raw) return null;
  let digits = String(raw).replace(/[^\d]/g, '');

  if (digits.startsWith('0092')) digits = digits.slice(4);
  else if (digits.startsWith('92')) digits = digits.slice(2);
  else if (digits.startsWith('0')) digits = digits.slice(1);

  // digits should now be the 10-digit subscriber number, e.g. 3001234567
  if (digits.length !== 10) {
    // Fall back to best-effort: keep last 10 digits if longer, otherwise
    // return whatever we have prefixed, rather than silently dropping data.
    if (digits.length > 10) digits = digits.slice(-10);
  }

  return `+92${digits}`;
}

// Used to validate a phone number a candidate TYPES themselves (Messenger/
// Instagram flows, which - unlike WhatsApp - never auto-capture a phone
// number from the platform) before accepting and normalizing it. Deliberately
// stricter than normalizePakistaniPhone's best-effort fallback, since here
// we want to reject obvious non-numbers rather than silently mangle them.
function isValidPakistaniPhone(raw) {
  if (!raw) return false;
  const digits = String(raw).replace(/[^\d]/g, '');
  if (digits.startsWith('0092') && digits.length === 14) return true;
  if (digits.startsWith('92') && digits.length === 12) return true;
  if (digits.startsWith('0') && digits.length === 11) return true;
  if (digits.length === 10 && digits.startsWith('3')) return true;
  return false;
}

module.exports = { normalizePakistaniPhone, isValidPakistaniPhone };
