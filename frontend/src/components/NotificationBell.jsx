import { useEffect, useRef, useState } from 'react';
import { apiFetch } from '../api.js';
import { formatDateTime } from '../timeFormat.js';
import Icon from './Icon.jsx';

function contactLabel(item) {
  return item.name || item.username || item.contactId;
}

// Top-right bell (see App.jsx content-header) - reuses the same unread
// counts already polled every 3s for the sidebar badges (unreadCount prop),
// but only fetches the actual preview LIST on demand when opened, so this
// stays lightweight rather than polling full conversation previews
// constantly in the background.
export default function NotificationBell({ unreadCount, onSelectItem }) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(false);
  const rootRef = useRef(null);

  function loadItems() {
    setLoading(true);
    apiFetch('/admin/notifications/unread')
      .then((data) => setItems(data.items))
      .catch(() => {})
      .finally(() => setLoading(false));
  }

  function toggleOpen() {
    setOpen((prev) => {
      const next = !prev;
      if (next) loadItems();
      return next;
    });
  }

  // Close on an outside click - standard dropdown behavior.
  useEffect(() => {
    if (!open) return;
    function handleClick(e) {
      if (rootRef.current && !rootRef.current.contains(e.target)) setOpen(false);
    }
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [open]);

  function handleItemClick(item) {
    setOpen(false);
    onSelectItem(item);
  }

  return (
    <div ref={rootRef} style={{ position: 'relative' }}>
      <button
        className="secondary icon-button"
        onClick={toggleOpen}
        aria-label={unreadCount > 0 ? `Notifications, ${unreadCount} unread` : 'Notifications'}
        title="Notifications"
      >
        <Icon name="bell" size={18} />
        {unreadCount > 0 && (
          <span
            style={{ position: 'absolute', top: -6, right: -6, fontSize: 11, lineHeight: '16px', minWidth: 18, padding: '1px 4px', borderRadius: 999, background: 'var(--danger-solid)', color: '#fff' }}
          >
            {unreadCount > 99 ? '99+' : unreadCount}
          </span>
        )}
      </button>

      {open && (
        <div
          style={{
            position: 'absolute',
            right: 0,
            top: '110%',
            width: 'min(340px, calc(100vw - 32px))',
            maxHeight: 420,
            overflowY: 'auto',
            background: 'var(--card-bg)',
            border: '1px solid var(--border)',
            borderRadius: 10,
            boxShadow: 'var(--shadow-pop)',
            zIndex: 50,
          }}
        >
          <div style={{ padding: '10px 14px', borderBottom: '1px solid var(--border)', fontWeight: 700, fontSize: 13 }}>
            Notifications
          </div>
          {loading && <p className="muted" style={{ padding: 14, margin: 0 }}>Loading…</p>}
          {!loading && items.length === 0 && (
            <p className="muted" style={{ padding: 14, margin: 0 }}>No new chats.</p>
          )}
          {!loading &&
            items.map((item) => (
              <div
                key={`${item.kind}:${item.contactId}`}
                onClick={() => handleItemClick(item)}
                style={{ padding: '10px 14px', borderBottom: '1px solid var(--border)', cursor: 'pointer' }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <strong style={{ fontSize: 13 }}>{contactLabel(item)}</strong>
                  <span className="badge neutral" style={{ fontSize: 9 }}>
                    {item.kind === 'social' ? 'Social' : item.office || 'WhatsApp'}
                  </span>
                </div>
                <div
                  className="muted"
                  style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginTop: 3 }}
                >
                  {item.lastDirection === 'out' ? '↳ ' : ''}
                  {item.lastMessage || ''}
                </div>
                <div className="muted" style={{ fontSize: 10.5, marginTop: 2 }}>{formatDateTime(item.lastTs)}</div>
              </div>
            ))}
        </div>
      )}
    </div>
  );
}
