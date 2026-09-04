import { useEffect, useRef, useState } from 'react';
import { tryLogin } from '../api.js';
import { requestNotificationPermissionNow } from '../notifications.js';

// How close the cursor can get to the button (measured to its center)
// before it dodges away - large enough that it moves BEFORE the cursor
// actually reaches it, per spec.
const DODGE_RADIUS = 90;
// Jump distance is deliberately larger than DODGE_RADIUS so a single jump
// always lands outside the cursor's current reach - otherwise a mousemove
// event firing mid-approach could re-trigger another jump a few pixels later
// and make the button vibrate instead of hopping cleanly to a new spot.
const DODGE_JUMP = 120;
// A short cooldown between jumps on top of that, purely so a fast, jittery
// mouse path can't fire two jumps in the same instant - keeps the motion
// reading as one deliberate hop instead of a stutter.
const DODGE_COOLDOWN_MS = 150;
// Horizontal range the button is allowed to roam within (relative to its
// normal resting position) - kept inside the card's width so it never gets
// clipped or wanders off.
const DODGE_MIN_X = -20;
const DODGE_MAX_X = 170;

export default function Login({ onSuccess }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(false);
  const [dodgeX, setDodgeX] = useState(0);
  const submitRef = useRef(null);
  const lastJumpAtRef = useRef(0);

  // Until both fields are actually filled in, the Sign In button can't be
  // clicked at all - AND it plays hard to get, hopping away the instant the
  // cursor gets close instead of waiting for an actual hover. Once both
  // fields have something in them, it snaps back to its normal spot and
  // becomes clickable like a normal button.
  const formIncomplete = !username.trim() || !password.trim();

  useEffect(() => {
    if (!formIncomplete) {
      setDodgeX(0);
      return;
    }
    function handleMouseMove(e) {
      const btn = submitRef.current;
      if (!btn) return;
      const now = Date.now();
      if (now - lastJumpAtRef.current < DODGE_COOLDOWN_MS) return;
      const rect = btn.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const dist = Math.hypot(e.clientX - cx, e.clientY - cy);
      if (dist >= DODGE_RADIUS) return;
      lastJumpAtRef.current = now;
      // Jump away from whichever side the cursor is approaching from,
      // instantly (no easing) so it's already gone before the cursor arrives.
      setDodgeX((prev) => {
        const away = cx >= e.clientX ? DODGE_JUMP : -DODGE_JUMP;
        const next = prev + away;
        // Bounced off an edge - flip direction so it doesn't get stuck
        // repeatedly slamming into the same wall while the cursor lingers.
        if (next > DODGE_MAX_X || next < DODGE_MIN_X) {
          return Math.max(DODGE_MIN_X, Math.min(DODGE_MAX_X, prev - away));
        }
        return next;
      });
    }
    window.addEventListener('mousemove', handleMouseMove);
    return () => window.removeEventListener('mousemove', handleMouseMove);
  }, [formIncomplete]);

  async function handleSubmit(e) {
    e.preventDefault();
    // Fired as the very first thing inside this click-originated handler,
    // BEFORE the async login call - browsers only treat a notification
    // permission request as a genuine user gesture within a short window
    // right after a real click, so this is the closest place to that click
    // in the whole app (see notifications.js). A no-op after the first time
    // (granted/denied), so it's safe to call on every login attempt.
    requestNotificationPermissionNow();
    setLoading(true);
    setError(null);
    try {
      const session = await tryLogin(username, password);
      onSuccess(session);
    } catch (err) {
      // A 429 (too many failed attempts - see routes/adminAuth.js) is a
      // completely different situation from a genuinely wrong password -
      // showing the generic message for both left no way to tell "your
      // password is wrong" apart from "wait 15 minutes and try again",
      // which is exactly what happened live: a real account's password kept
      // "not working" when the account was actually just locked out.
      setError(err.status === 429 ? err.message : 'Invalid username or password.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="login-page">
      <div className="login-bg-logo" aria-hidden="true">
        <div className="login-bg-logo-float">
          <img src="/aims_logo.png" alt="" />
        </div>
      </div>
      <div className="login-shell">
        <div className="card">
          <img
            src="/aims_logo.png"
            alt="Aims Tech"
            style={{ display: 'block', maxWidth: 220, width: '100%', height: 'auto', margin: '0 auto 16px' }}
          />
          <h2 style={{ textAlign: 'center' }}>Aims Bot Admin</h2>
          <p className="muted" style={{ textAlign: 'center' }}>Sign in with your admin account, or your office's HR login.</p>
          <form onSubmit={handleSubmit}>
            <label htmlFor="username">Username</label>
            <input id="username" type="text" value={username} onChange={(e) => setUsername(e.target.value)} />
            <label htmlFor="password">Password</label>
            <input id="password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
            {error && <p className="status-line error">{error}</p>}
            <div className="button-row" style={{ position: 'relative' }}>
              <button
                ref={submitRef}
                type="submit"
                disabled={loading || formIncomplete}
                style={{
                  transform: `translateX(${dodgeX}px)`,
                  transition: 'transform 0.08s ease-out',
                }}
                title={formIncomplete ? 'Enter your username and password first' : undefined}
              >
                {loading ? 'Signing in…' : 'Sign In'}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
