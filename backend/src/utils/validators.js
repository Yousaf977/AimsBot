const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isValidEmail(value) {
  return typeof value === 'string' && EMAIL_REGEX.test(value.trim());
}

// Candidates often prefix their email with "@" (treating it like a social
// media handle, e.g. pasting "@name@gmail.com") - stripping a leading run of
// "@" turns that into a normal valid address without making them retype it.
function cleanEmailCandidate(value) {
  if (typeof value !== 'string') return value;
  return value.trim().replace(/^@+/, '');
}

// Applies to every dashboard login password (HR and custom Admin accounts) -
// any mix of letters/numbers/symbols counts, length is all that's checked.
const MIN_PASSWORD_LENGTH = 4;

function isValidPassword(value) {
  return typeof value === 'string' && value.length >= MIN_PASSWORD_LENGTH;
}

module.exports = { isValidEmail, cleanEmailCandidate, isValidPassword, MIN_PASSWORD_LENGTH };
