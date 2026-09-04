// Native OS/browser desktop notifications (the Notification Web API) - so an
// incoming call or new message shows up as a real PC-side popup even when
// the dashboard isn't the focused tab/window (the browser doesn't have to be
// the active app at all), since HR/admin can't be expected to keep the
// dashboard tab open and staring at it all day. Distinct from the existing
// in-app banner (CallManager.jsx)/sidebar badge - this is purely an
// additional, OS-level alert layered on top of those.

let permissionRequested = false;

// Chrome/Firefox increasingly require Notification.requestPermission() to be
// called as the DIRECT, synchronous result of a real click - not from a
// useEffect that merely runs sometime after login, even if login itself was
// a click. Called that way, the browser silently ignores the request rather
// than showing the prompt, which is exactly why a first attempt at this (via
// useEffect on session) never actually asked the user anything. This one is
// only ever wired to an explicit "Enable Notifications" button's onClick.
export function requestNotificationPermissionNow() {
  if (typeof window === 'undefined' || !('Notification' in window)) return Promise.resolve('unsupported');
  return Notification.requestPermission().catch(() => 'denied');
}

export function notificationSupportStatus() {
  if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
  return Notification.permission; // 'default' | 'granted' | 'denied'
}

// Best-effort automatic attempt right after login - works in some browsers/
// versions, harmless no-op in the stricter ones. The explicit button above
// is the reliable path; this just saves a click when it does work.
export function ensureNotificationPermission() {
  if (typeof window === 'undefined' || !('Notification' in window)) return;
  if (Notification.permission === 'default' && !permissionRequested) {
    permissionRequested = true;
    Notification.requestPermission().catch(() => {});
  }
}

// Fails silently everywhere it can't work (no Notification support, denied
// permission, or the rare browser that throws from the constructor itself) -
// the in-app banner/badge are the reliable fallback either way, so a
// notification failure here must never surface as a user-facing error.
// Returns a short status string ('shown'/'not-granted'/'unsupported'/
// 'error:<message>') purely so a caller can optionally report back what
// actually happened on this end (see CallManager.jsx's diagnostic report) -
// callers that don't care can just ignore the return value.
export function showDesktopNotification(title, options = {}) {
  if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
  if (Notification.permission !== 'granted') return 'not-granted';
  try {
    const notif = new Notification(title, options);
    notif.onclick = () => {
      window.focus();
      notif.close();
    };
    return 'shown';
  } catch (err) {
    return `error:${err.message}`;
  }
}

// Registered once at app startup (see App.jsx) - a no-op the moment after
// the first successful registration, since the browser remembers it across
// reloads. Only used to unlock notification action buttons (see sw.js) -
// this app has no offline/caching behavior and the worker deliberately does
// nothing else.
export function registerServiceWorker() {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('/sw.js').catch(() => {
    /* action buttons just won't be available - showCallNotification below
       falls back to a plain Notification in that case */
  });
}

// Incoming-call notification, shown via the Service Worker registered above.
// IMPORTANT: deliberately has NO `actions` (no on-notification Answer/
// Decline buttons) - confirmed by direct testing that Windows silently
// drops the ENTIRE notification (not just the buttons) when a
// ServiceWorkerRegistration notification includes `actions` on at least one
// real machine, even though the exact same call reports success
// (`showNotification()` resolves normally either way - the browser itself
// has no idea the OS dropped it). A visible notification with one extra
// click (open the tab, then Accept/Reject in the existing banner) is far
// more valuable than an invisible one with buttons nobody ever sees.
// `data` is preserved so a click (anywhere on the body) still focuses the
// right tab via sw.js's notificationclick handler.
export async function showCallNotification(title, body, data) {
  if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
  if (Notification.permission !== 'granted') return 'not-granted';

  if ('serviceWorker' in navigator) {
    try {
      const registration = await navigator.serviceWorker.ready;
      await registration.showNotification(title, {
        body,
        tag: 'incoming-call',
        requireInteraction: true,
        data: { type: 'incoming-call', ...data },
      });
      return 'shown';
    } catch (err) {
      // fall through to the plain notification below
    }
  }
  return showDesktopNotification(title, { body, tag: 'incoming-call', requireInteraction: true });
}
