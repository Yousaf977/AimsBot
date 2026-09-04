// Service Worker for the incoming-call notification (see notifications.js
// showCallNotification). Action buttons (Answer/Decline directly on the
// notification) were tried and deliberately REMOVED - confirmed by direct
// testing that Windows silently drops the entire notification (not just the
// buttons) when a ServiceWorkerRegistration notification includes `actions`,
// at least on one real machine - so notifications.js no longer sets any.
// This worker still exists because a plain page Notification can't be shown
// while relying on click-through to reliably focus/wake the right tab the
// same way a Service Worker notification can; it does no caching/offline
// support, nothing else.
//
// Every click (there are no buttons left to distinguish) relays back to the
// dashboard tab as a 'focus' action via postMessage, which is a no-op today
// (the tab already gets focused by the browser itself) - kept as
// infrastructure in case action buttons become viable again on a browser/OS
// combination that doesn't have this bug.

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('notificationclick', (event) => {
  const { action, notification } = event;
  const data = notification.data || {};
  notification.close();

  if (data.type !== 'incoming-call') return;

  // 'decline'/'answer' are the two action buttons; clicking the
  // notification body itself (action === '') just focuses the tab, same as
  // the old plain-Notification onclick behavior - the existing in-app red
  // banner is still there for the HR to act on manually.
  const relayedAction = action === 'decline' ? 'decline' : action === 'answer' ? 'answer' : 'focus';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      if (clients.length === 0) {
        // The tab that created this notification should always still be
        // open (see comment above) - this is just a defensive fallback in
        // case it was somehow closed in between the ring and the click.
        return self.clients.openWindow('/');
      }
      const client = clients[0];
      client.postMessage({ type: 'call_notification_action', action: relayedAction, waCallId: data.waCallId });
      return client.focus();
    })
  );
});
