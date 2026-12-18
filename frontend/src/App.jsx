import { useEffect, useRef, useState } from 'react';
import { getCredentials, getSession, clearCredentials, UNAUTHORIZED_EVENT } from './api.js';
import Login from './components/Login.jsx';
import Icon from './components/Icon.jsx';
import DashboardOverview from './components/DashboardOverview.jsx';
import OfficeCard from './components/OfficeCard.jsx';
import WhatsAppNumbersManager from './components/WhatsAppNumbersManager.jsx';
import WebhookSettings from './components/WebhookSettings.jsx';
import GoogleIntegration from './components/GoogleIntegration.jsx';
import CompanyInfoEditor from './components/CompanyInfoEditor.jsx';
import MessageTemplates from './components/MessageTemplates.jsx';
import LeadsViewer from './components/LeadsViewer.jsx';
import OutcomeTracker from './components/OutcomeTracker.jsx';
import TardyReport from './components/TardyReport.jsx';
import TardySyncSettings from './components/TardySyncSettings.jsx';
import TeamsSyncSettings from './components/TeamsSyncSettings.jsx';
import CvDatabase from './components/CvDatabase.jsx';
import ReferralsViewer from './components/ReferralsViewer.jsx';
import InterviewEvaluationForm from './components/InterviewEvaluationForm.jsx';
import SocialIntegrations from './components/SocialIntegrations.jsx';
import LearningCenter from './components/LearningCenter.jsx';
import ConversationsInbox from './components/ConversationsInbox.jsx';
import SocialMediaChats from './components/SocialMediaChats.jsx';
import CallLog from './components/CallLog.jsx';
import RolesManager from './components/RolesManager.jsx';
import CallManager from './components/CallManager.jsx';
import InterviewScheduler from './components/InterviewScheduler.jsx';
import NotificationBell from './components/NotificationBell.jsx';
import { apiFetch } from './api.js';
import {
  ensureNotificationPermission,
  showDesktopNotification,
  requestNotificationPermissionNow,
  notificationSupportStatus,
} from './notifications.js';

// Office (HR) accounts only ever see these three - everything else is
// admin-only. Matches the requireAdmin gating on the backend exactly, so
// this is purely a UI convenience (the real enforcement is server-side).
const OFFICE_NAV_ITEMS = [
  { key: 'dashboard', label: 'Analytics Dashboard', icon: 'grid' },
  { key: 'conversations', label: 'Conversations', icon: 'chat' },
  { key: 'socialchats', label: 'Social Media Chats', icon: 'share' },
  { key: 'calllogs', label: 'Call Log', icon: 'phone' },
  { key: 'interviews', label: 'Scheduled Interviews', icon: 'pin' },
  { key: 'leads', label: 'Leads', icon: 'users' },
  { key: 'outcomeTracker', label: 'Interview Outcomes', icon: 'checklist' },
  { key: 'tardy', label: 'Tardy Points', icon: 'clock' },
  { key: 'cvdatabase', label: 'CV Database', icon: 'paperclip' },
  { key: 'referrals', label: 'Referrals', icon: 'link' },
  { key: 'evaluation', label: 'Interview Evaluation', icon: 'checklist' },
];

const ADMIN_NAV_ITEMS = [
  { key: 'dashboard', label: 'Analytics Dashboard', icon: 'grid' },
  { key: 'conversations', label: 'Conversations', icon: 'chat' },
  { key: 'socialchats', label: 'Social Media Chats', icon: 'share' },
  { key: 'calllogs', label: 'Call Log', icon: 'phone' },
  { key: 'interviews', label: 'Scheduled Interviews', icon: 'pin' },
  { key: 'outcomeTracker', label: 'Interview Outcomes', icon: 'checklist' },
  { key: 'meta', label: 'WhatsApp Numbers', icon: 'chat' },
  { key: 'social', label: 'Facebook & Instagram', icon: 'share' },
  { key: 'webhook', label: 'Webhook Settings', icon: 'link' },
  { key: 'google', label: 'Google Integration', icon: 'cloud' },
  { key: 'company', label: 'Company Info', icon: 'building' },
  { key: 'templates', label: 'Message Templates', icon: 'chat' },
  { key: 'learning', label: 'Learning Center', icon: 'brain' },
  { key: 'hr', label: 'Assign Roles', icon: 'users' },
  { key: 'tardySync', label: 'Tardy Sync Agents', icon: 'clock' },
  { key: 'teamsSync', label: 'Teams Attendance Sync', icon: 'chat' },
  { key: 'leads', label: 'Leads', icon: 'users' },
  { key: 'tardy', label: 'Tardy Points', icon: 'clock' },
  { key: 'cvdatabase', label: 'CV Database', icon: 'paperclip' },
  { key: 'referrals', label: 'Referrals', icon: 'link' },
  { key: 'evaluation', label: 'Interview Evaluation', icon: 'checklist' },
];

// These 8 sections render as a single collapsible "Admin Settings" dropdown
// in the sidebar instead of 8 separate flat top-level items - purely a
// rendering grouping (see the sidebarItems derivation in App() below), it
// does not change what ADMIN_NAV_ITEMS/GRANTABLE_SECTIONS/canAccess mean at
// all, so permission logic elsewhere in this file is untouched.
//
// tardySync ("Sync Agent Status"/"Sync Now") lives here rather than on the
// Tardy Points tab itself per explicit instruction, so HR can't reach the
// sync-agent controls just by opening Tardy Points to view their own
// office's points - it now needs to be explicitly granted via Assign Roles
// like every other Admin Settings section, same as the rest of this list.
const ADMIN_SETTINGS_KEYS = ['meta', 'social', 'webhook', 'google', 'company', 'templates', 'learning', 'hr', 'tardySync', 'teamsSync'];

// The exact set of sections a restricted_admin account can be granted -
// derived straight from ADMIN_NAV_ITEMS so RolesManager.jsx's checkboxes can
// never drift out of sync with the actual nav. "dashboard" (always free) and
// "hr"/Assign Roles (never grantable, root-admin-only always - see
// requireAdmin vs requireSection in routes/adminAuth.js) are excluded.
export const GRANTABLE_SECTIONS = ADMIN_NAV_ITEMS.filter((item) => item.key !== 'dashboard' && item.key !== 'hr');

// The subset of sections an HR (office) login can be individually
// granted/denied via Assign Roles' "Edit Access" - exactly the sections an
// HR account has ever had automatic access to (see backend routes/admin.js
// HR_SECTION_KEYS, and requireSection's null-permissions-means-unrestricted
// default). "dashboard" is excluded - every logged-in account always has it.
export const HR_GRANTABLE_SECTIONS = OFFICE_NAV_ITEMS.filter((item) => item.key !== 'dashboard');

const TITLES = {
  dashboard: { title: 'Recruitment Analytics' },
  meta: { title: 'WhatsApp Numbers' },
  social: { title: 'Facebook & Instagram' },
  webhook: { title: 'Webhook Settings' },
  google: { title: 'Google Integration' },
  company: { title: 'Company Info' },
  templates: { title: 'Message Templates' },
  learning: { title: 'Learning Center' },
  hr: { title: 'Assign Roles' },
  tardySync: { title: 'Tardy Sync Agents' },
  teamsSync: { title: 'Teams Attendance Sync' },
  conversations: { title: 'Conversations' },
  socialchats: { title: 'Social Media Chats' },
  calllogs: { title: 'Call Log' },
  interviews: { title: 'Scheduled Interviews' },
  leads: { title: 'Leads' },
  outcomeTracker: { title: 'Interview Outcomes' },
  tardy: { title: 'Tardy Points' },
  cvdatabase: { title: 'CV Database' },
  referrals: { title: 'Referrals' },
  evaluation: { title: 'Interview Evaluation' },
};

// How long a press must be held (without moving much) before it "arms" into
// reorder mode - a quick tap under this still navigates normally, exactly
// like before this feature existed. MOVE_CANCEL_PX is how much wobble is
// tolerated pre-arming before it's treated as a scroll/misclick instead of
// an intentional press-and-hold.
const LONG_PRESS_MS = 380;
const MOVE_CANCEL_PX = 6;

// Rebuilds the nav list in a previously-saved custom order - any key not in
// the saved order (a brand-new nav item shipped since the user last
// reordered, or a role/permission change that added a section) is appended
// at the end in its natural position, so it's never silently hidden.
function applyStoredOrder(items, storedKeys) {
  if (!storedKeys || !storedKeys.length) return items;
  const remaining = new Map(items.map((it) => [it.key, it]));
  const ordered = [];
  storedKeys.forEach((k) => {
    if (remaining.has(k)) {
      ordered.push(remaining.get(k));
      remaining.delete(k);
    }
  });
  items.forEach((it) => {
    if (remaining.has(it.key)) ordered.push(it);
  });
  return ordered;
}

// Long-press-to-rearrange sidebar nav, per spec: a normal quick click still
// navigates; only a sustained press (LONG_PRESS_MS) "arms" drag mode, after
// which moving the pointer up/down live-reorders the list, matching the
// familiar mobile-homescreen-icon interaction. The chosen order is saved to
// localStorage (per role, via `storageKey`) so it persists across reloads.
function DraggableNav({ items, activeTab, onSelect, storageKey, unreadCounts, collapsed, onExpand }) {
  // Manual open/closed override for the "Admin Settings" group, keyed by
  // group key - undefined means "no manual choice yet", in which case the
  // group defaults to open exactly when the current page lives inside it
  // (see isGroupOpen below), so navigating there some other way (e.g. a
  // stale tab restored on reload) never hides the active page inside a
  // collapsed group.
  const [expandedGroups, setExpandedGroups] = useState({});

  function isGroupOpen(item) {
    const manual = expandedGroups[item.key];
    if (manual !== undefined) return manual;
    return item.children.some((c) => c.key === activeTab);
  }

  const [order, setOrder] = useState(() => {
    try {
      const raw = localStorage.getItem(storageKey);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  });
  const [liveItems, setLiveItems] = useState(() => applyStoredOrder(items, order));
  const [draggingKey, setDraggingKey] = useState(null);

  // Re-sync whenever the underlying item SET changes (different role/
  // permissions, or a fresh login) - re-applies whatever order was saved
  // for this storageKey, appending any brand-new items at the end.
  useEffect(() => {
    setLiveItems(applyStoredOrder(items, order));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, storageKey]);

  // Keep the current page's entry in view when the list is long enough to scroll.
  const navRef = useRef(null);
  useEffect(() => {
    navRef.current?.querySelector('.nav-item.active:not(.nav-group-toggle)')?.scrollIntoView({ block: 'nearest' });
  }, [activeTab, collapsed]);

  const pressTimerRef = useRef(null);
  const armedRef = useRef(false);
  const draggedKeyRef = useRef(null);
  const startYRef = useRef(0);
  const suppressClickRef = useRef(false);
  const itemRefs = useRef({});

  function clearPressTimer() {
    if (pressTimerRef.current) {
      clearTimeout(pressTimerRef.current);
      pressTimerRef.current = null;
    }
  }

  function handlePointerDown(e, key) {
    if (e.button != null && e.button !== 0) return; // primary mouse button / touch only
    startYRef.current = e.clientY;
    armedRef.current = false;
    draggedKeyRef.current = key;
    clearPressTimer();
    pressTimerRef.current = setTimeout(() => {
      armedRef.current = true;
      setDraggingKey(key);
    }, LONG_PRESS_MS);
  }

  function handlePointerMove(e) {
    if (!draggedKeyRef.current) return;

    if (!armedRef.current) {
      // Hasn't held long enough yet - any real movement means this is a
      // click/scroll gesture, not a press-and-hold, so bail out entirely.
      if (Math.abs(e.clientY - startYRef.current) > MOVE_CANCEL_PX) {
        clearPressTimer();
        draggedKeyRef.current = null;
      }
      return;
    }

    const currentKey = draggedKeyRef.current;
    setLiveItems((prev) => {
      const fromIndex = prev.findIndex((it) => it.key === currentKey);
      if (fromIndex === -1) return prev;
      let targetIndex = fromIndex;
      for (let i = 0; i < prev.length; i++) {
        const el = itemRefs.current[prev[i].key];
        if (!el) continue;
        targetIndex = i;
        if (e.clientY < el.getBoundingClientRect().top + el.getBoundingClientRect().height / 2) break;
      }
      if (targetIndex === fromIndex) return prev;
      const next = prev.slice();
      const [moved] = next.splice(fromIndex, 1);
      // targetIndex was computed against the ORIGINAL array - removing the
      // dragged item above shifts every later index down by one, so inserting
      // at the raw targetIndex would land one slot too far when dragging
      // downward (a classic off-by-one for "move item within same array").
      const insertAt = targetIndex > fromIndex ? targetIndex - 1 : targetIndex;
      next.splice(insertAt, 0, moved);
      return next;
    });
  }

  function finishPress() {
    clearPressTimer();
    if (armedRef.current) {
      // A real drag happened - persist the new order and swallow the
      // click that would otherwise fire on pointer-up (a drag should
      // rearrange, not also navigate to whatever it landed on).
      suppressClickRef.current = true;
      const newOrder = liveItems.map((it) => it.key);
      setOrder(newOrder);
      try {
        localStorage.setItem(storageKey, JSON.stringify(newOrder));
      } catch {
        /* localStorage unavailable (private browsing etc.) - reorder still works for this session */
      }
    }
    armedRef.current = false;
    draggedKeyRef.current = null;
    setDraggingKey(null);
  }

  // A click on a plain item navigates; a click on the "Admin Settings"
  // group toggles it open/closed instead (its children navigate on their
  // own click, see below) - either way, a click that immediately follows a
  // real drag is swallowed, same as before this group concept existed.
  function handleClick(item) {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    if (item.group && collapsed) {
      // The icon rail has no room for sub-items - open the full sidebar.
      onExpand();
      setExpandedGroups((prev) => ({ ...prev, [item.key]: true }));
    } else if (item.group) {
      setExpandedGroups((prev) => ({ ...prev, [item.key]: !isGroupOpen(item) }));
    } else {
      onSelect(item.key);
    }
  }

  return (
    <nav ref={navRef} className="sidebar-nav" onPointerMove={handlePointerMove} onPointerUp={finishPress} onPointerLeave={finishPress} onPointerCancel={finishPress}>
      {liveItems.map((item) => {
        if (item.group) {
          const open = !collapsed && isGroupOpen(item);
          const containsActive = item.children.some((c) => c.key === activeTab);
          return (
            <div key={item.key} className="nav-group">
              <button
                ref={(el) => { itemRefs.current[item.key] = el; }}
                className={`nav-item nav-group-toggle ${open ? 'open' : ''} ${containsActive ? 'active' : ''} ${draggingKey === item.key ? 'dragging' : ''}`}
                style={{ touchAction: 'none' }}
                onPointerDown={(e) => handlePointerDown(e, item.key)}
                onClick={() => handleClick(item)}
                aria-expanded={open}
                title={collapsed ? item.label : undefined}
              >
                <span className="icon-wrap"><Icon name={item.icon} size={17} /></span>
                <span className="nav-label">{item.label}</span>
                <span className="nav-group-chevron"><Icon name="chevronDown" size={14} /></span>
              </button>
              {open && (
                <div className="nav-subitems">
                  {item.children.map((child) => (
                    <button
                      key={child.key}
                      className={`nav-item nav-subitem ${activeTab === child.key ? 'active' : ''}`}
                      onClick={() => onSelect(child.key)}
                    >
                      <span className="icon-wrap"><Icon name={child.icon} size={15} /></span>
                      <span className="nav-label">{child.label}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          );
        }
        const unread =
          item.key === 'conversations' ? unreadCounts.conversations : item.key === 'socialchats' ? unreadCounts.socialChats : 0;
        return (
          <button
            key={item.key}
            ref={(el) => { itemRefs.current[item.key] = el; }}
            className={`nav-item ${activeTab === item.key ? 'active' : ''} ${draggingKey === item.key ? 'dragging' : ''}`}
            style={{ touchAction: 'none' }}
            onPointerDown={(e) => handlePointerDown(e, item.key)}
            onClick={() => handleClick(item)}
            aria-current={activeTab === item.key ? 'page' : undefined}
            title={collapsed ? item.label : undefined}
          >
            <span className="icon-wrap"><Icon name={item.icon} size={17} /></span>
            <span className="nav-label">{item.label}</span>
            {unread > 0 && <span className="nav-badge unread-badge">{unread > 99 ? '99+' : unread}</span>}
          </button>
        );
      })}
    </nav>
  );
}

// Re-checked every 30s so the sidebar's "Online" is always a real answer, not
// just what was true when the page first loaded.
function useServerOnline() {
  const [online, setOnline] = useState(true);
  useEffect(() => {
    let cancelled = false;
    function check() {
      fetch('/api/health', { cache: 'no-store' })
        .then((res) => !cancelled && setOnline(res.ok))
        .catch(() => !cancelled && setOnline(false));
    }
    check();
    const id = setInterval(check, 30000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);
  return online;
}

// Small per-browser display preferences. Falls back to in-memory only when
// localStorage is unavailable (private browsing etc.).
function usePreference(key, initial) {
  const [value, setValue] = useState(() => {
    try {
      return localStorage.getItem(key) || initial;
    } catch {
      return initial;
    }
  });
  function update(next) {
    setValue(next);
    try {
      localStorage.setItem(key, next);
    } catch {
      /* still applies for this visit */
    }
  }
  return [value, update];
}

export default function App() {
  const [session, setSession] = useState(() => (getCredentials() ? getSession() : null));
  const [tab, setTab] = useState('dashboard');
  const [metaSubTab, setMetaSubTab] = useState('offices');
  const [offices, setOffices] = useState([]);
  const [unreadCounts, setUnreadCounts] = useState({ conversations: 0, socialChats: 0 });
  const online = useServerOnline();
  // index.html applies the saved theme before first paint; this keeps it in sync.
  const [theme, setTheme] = usePreference('aimsbot_theme', 'light');
  const [sidebarMode, setSidebarMode] = usePreference('aimsbot_sidebar', 'full');
  const [drawerOpen, setDrawerOpen] = useState(false); // small screens only
  const collapsed = sidebarMode === 'rail' && !drawerOpen;
  const [notifPermission, setNotifPermission] = useState(() => notificationSupportStatus());
  // Set when a notification bell item is clicked - tells ConversationsInbox/
  // SocialMediaChats which exact contact to jump straight into (see their
  // openRequest effects). `token` changes on every click so re-clicking the
  // same notification still re-triggers the deep-link even though nothing
  // else in the object changed.
  const [notificationOpen, setNotificationOpen] = useState(null);

  // Any 401 (password reset, revoked account) returns to the Login screen.
  useEffect(() => {
    const onUnauthorized = () => setSession(null);
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    if (!drawerOpen) return undefined;
    const onKey = (e) => e.key === 'Escape' && setDrawerOpen(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawerOpen]);

  function handleNotificationSelect(item) {
    setTab(item.kind === 'social' ? 'socialchats' : 'conversations');
    setNotificationOpen({ kind: item.kind, contactId: item.contactId, office: item.office, token: Date.now() });
  }

  const isAdmin = session?.role === 'admin';
  const isRestrictedAdmin = session?.role === 'restricted_admin';

  // Root admin: unrestricted. Restricted admin: only sections explicitly
  // granted (never "hr"/Assign Roles - that's never grantable, see
  // GRANTABLE_SECTIONS above). Office (HR): none of these admin-tier
  // sections at all - it renders OFFICE_NAV_ITEMS instead, unaffected.
  function canAccess(section) {
    if (isAdmin) return true;
    if (isRestrictedAdmin) return session.permissions?.includes(section);
    return false;
  }

  // HR (office) accounts are unrestricted by default (session.permissions
  // is null) - same as always. Only once Assign Roles' "Edit Access" has
  // explicitly narrowed an account (a real array, even an empty one) does
  // this filter anything out - see backend routes/adminAuth.js requireSection.
  function hrCanAccess(section) {
    return session.permissions === null || session.permissions === undefined || session.permissions.includes(section);
  }

  function loadOffices() {
    if (!isAdmin && !isRestrictedAdmin) return; // office (HR) accounts can't call this - nothing to load
    apiFetch('/admin/offices')
      .then((data) => setOffices(data.offices))
      .catch(() => {});
  }

  useEffect(() => {
    if (session) loadOffices();
  }, [session]);

  // Requests OS notification permission once, right after login (a real
  // user gesture chain) - see notifications.js.
  useEffect(() => {
    if (session) ensureNotificationPermission();
  }, [session]);

  // Powers the sidebar's blinking unread badges (see routes/admin.js
  // GET /unread-counts) - polled at the top level, regardless of which tab is
  // open, so the badge is accurate even while looking at a different section.
  // `prevTotalRef` additionally drives a desktop notification (see
  // notifications.js) whenever the combined count goes UP - null on the
  // very first poll after login so an already-existing pile of unread
  // messages never fires a notification on load, only genuinely new ones.
  const prevTotalRef = useRef(null);
  const refreshUnreadCounts = () => {
    apiFetch('/admin/unread-counts')
      .then((data) => {
        setUnreadCounts(data);
        const total = (data.conversations || 0) + (data.socialChats || 0);
        if (prevTotalRef.current !== null && total > prevTotalRef.current) {
          showDesktopNotification('💬 New message', {
            body: 'You have a new message waiting in the dashboard.',
            tag: 'new-message',
          });
        }
        prevTotalRef.current = total;
      })
      .catch(() => {});
  };

  useEffect(() => {
    if (!session) return;
    prevTotalRef.current = null;
    let cancelled = false;
    function poll() {
      if (!cancelled) refreshUnreadCounts();
    }
    poll();
    const id = setInterval(poll, 3000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [session]);

  if (!session) {
    return (
      <div className="app-layout" style={{ background: 'var(--bg)', width: '100%' }}>
        <div className="main-column">
          <div className="content">
            <Login onSuccess={setSession} />
          </div>
        </div>
      </div>
    );
  }

  // Root admin sees the full admin nav, including "Assign Roles" (hr). A
  // restricted_admin never gets that tab through the normal permissions
  // system (it's not in GRANTABLE_SECTIONS/canAccess at all - full role
  // management stays root-only forever), but one that's been granted
  // canManageHr gets a scoped-down version of the SAME tab (HR logins only,
  // limited to its own offices - see RolesManager.jsx), so it needs "hr"
  // added back in as a special case here.
  const navItems = isAdmin
    ? ADMIN_NAV_ITEMS
    : isRestrictedAdmin
    ? ADMIN_NAV_ITEMS.filter((item) => item.key === 'dashboard' || canAccess(item.key) || (item.key === 'hr' && session.canManageHr))
    : OFFICE_NAV_ITEMS.filter((item) => item.key === 'dashboard' || hrCanAccess(item.key));
  // Guard against landing on an admin-only/ungranted tab (e.g. a stale tab
  // from a previous session in the same browser) - always fall back to
  // something the current account is actually allowed to see.
  const activeTab = navItems.some((i) => i.key === tab) ? tab : 'dashboard';
  const meta = TITLES[activeTab];

  // Purely a sidebar RENDERING grouping - collapses WhatsApp Numbers/
  // Facebook & Instagram/Webhook Settings/Google Integration/Company Info/
  // Learning Center/Assign Roles into one "Admin Settings" dropdown instead
  // of 7 flat top-level items. Built from navItems (already filtered by
  // role/permissions above), so a restricted_admin only ever sees the
  // subset of these it's actually been granted, and the group is omitted
  // entirely if it would grant none of them - it can never show more than
  // canAccess() already allows. Office (HR) accounts never get this group:
  // none of ADMIN_SETTINGS_KEYS are ever in OFFICE_NAV_ITEMS to begin with.
  const settingsChildren = navItems.filter((item) => ADMIN_SETTINGS_KEYS.includes(item.key));
  const sidebarItems = settingsChildren.length
    ? [
        ...navItems.filter((item) => !ADMIN_SETTINGS_KEYS.includes(item.key)),
        { key: 'adminSettings', label: 'Admin Settings', icon: 'settings', group: true, children: settingsChildren },
      ]
    : navItems;

  return (
    <div className="app-layout">
      <CallManager session={session} />
      {drawerOpen && <button className="sidebar-scrim" aria-label="Close menu" onClick={() => setDrawerOpen(false)} />}
      <aside className={`sidebar ${collapsed ? 'collapsed' : ''} ${drawerOpen ? 'drawer-open' : ''}`}>
        <div className="sidebar-logo">
          <img src="/aims_favicon.png" alt="" className="sidebar-logo-mark" />
          <div className="sidebar-logo-text">
            <div className="brand">AIMS Technologies</div>
            <div className="tagline">
              {isAdmin ? 'Recruitment admin' : isRestrictedAdmin ? `${session.username} (Restricted Admin)` : `${session.office} HR`}
            </div>
          </div>
          <button
            className="icon-button collapse-button"
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            onClick={() => setSidebarMode(collapsed ? 'full' : 'rail')}
          >
            <span className="collapse-icon"><Icon name="sidebar" size={17} /></span>
          </button>
        </div>

        <DraggableNav
          items={sidebarItems}
          activeTab={activeTab}
          onSelect={(key) => {
            setTab(key);
            setDrawerOpen(false);
          }}
          storageKey={`aimsbot_nav_order_${session.role}`}
          unreadCounts={unreadCounts}
          collapsed={collapsed}
          onExpand={() => setSidebarMode('full')}
        />

        <div className="sidebar-footer">
          <div className="sidebar-status" title={online ? 'Server online' : 'Server offline'}>
            <span className={`status-dot ${online ? '' : 'offline'}`} />
            <span className="sidebar-footer-detail">{online ? 'Server online' : 'Server offline'}</span>
          </div>
          <div className="sidebar-footer-detail">
          <div className="muted-line">
            {isAdmin
              ? `Serving ${offices.filter((o) => o.verified).length} of 3 offices`
              : isRestrictedAdmin
              ? (session.offices || []).join(', ') || 'No offices assigned'
              : session.office}
          </div>
          {notifPermission === 'unsupported' && (
            <p className="muted" style={{ marginTop: 8, marginBottom: 0 }}>This browser can't show desktop notifications.</p>
          )}
          {notifPermission === 'default' && (
            <button
              className="secondary"
              onClick={() => requestNotificationPermissionNow().then(setNotifPermission)}
            >
              Turn on notifications
            </button>
          )}
          {notifPermission === 'denied' && (
            <p className="muted" style={{ marginTop: 8, marginBottom: 0 }}>
              Notifications blocked - click the 🔒/ⓘ icon next to the address bar and allow Notifications for this
              site to get call/message popups on this PC.
            </p>
          )}
          </div>
        </div>
        <button className="sidebar-signout" title="Sign out" onClick={() => { clearCredentials(); setSession(null); }}>
          <Icon name="signOut" size={17} /> <span className="nav-label">Sign out</span>
        </button>
      </aside>

      <div className="main-column">
        {!online && (
          <div className="top-banner" role="alert">
            Can't reach the server. New messages and changes won't load until it's back.
          </div>
        )}
        <div className={`content ${activeTab === 'conversations' || activeTab === 'socialchats' ? 'content-chat' : ''} ${activeTab === 'conversations' || activeTab === 'socialchats' || activeTab === 'cvdatabase' || activeTab === 'leads' || activeTab === 'outcomeTracker' || activeTab === 'evaluation' || activeTab === 'calllogs' || activeTab === 'google' || activeTab === 'learning' || activeTab === 'hr' || activeTab === 'tardy' || activeTab === 'referrals' ? 'content-wide' : ''}`}>
          <div className="content-header">
            <button className="secondary icon-button menu-button" aria-label="Open menu" onClick={() => setDrawerOpen(true)}>
              <Icon name="menu" size={18} />
            </button>
            <h1 style={{ flex: 1, minWidth: 0 }}>{meta.title}</h1>
            <button
              className="secondary icon-button"
              aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
              title={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
              onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
            >
              <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={18} />
            </button>
            <NotificationBell
              unreadCount={(unreadCounts.conversations || 0) + (unreadCounts.socialChats || 0)}
              onSelectItem={handleNotificationSelect}
            />
          </div>

          {activeTab === 'dashboard' && <DashboardOverview session={session} onNavigate={setTab} />}

          {activeTab === 'meta' && canAccess('meta') && (
            <>
              <div className="button-row" style={{ marginTop: 0 }}>
                <button
                  className={metaSubTab === 'offices' ? '' : 'secondary'}
                  onClick={() => setMetaSubTab('offices')}
                >
                  Offices
                </button>
                {!isRestrictedAdmin && (
                  <button
                    className={metaSubTab === 'addNumber' ? '' : 'secondary'}
                    onClick={() => setMetaSubTab('addNumber')}
                  >
                    + Add New Number
                  </button>
                )}
              </div>

              {metaSubTab === 'offices' && (
                <div className="grid-cards">
                  {(isRestrictedAdmin ? offices.filter((o) => session.offices?.includes(o.city)) : offices).map((office) => (
                    <OfficeCard key={office.city} office={office} onChanged={loadOffices} canManageNumbers={isAdmin} />
                  ))}
                </div>
              )}

              {metaSubTab === 'addNumber' && !isRestrictedAdmin && (
                <WhatsAppNumbersManager offices={offices} onChanged={loadOffices} />
              )}
            </>
          )}

          {activeTab === 'social' && canAccess('social') && <SocialIntegrations />}
          {activeTab === 'webhook' && canAccess('webhook') && <WebhookSettings />}
          {activeTab === 'google' && canAccess('google') && <GoogleIntegration />}
          {activeTab === 'company' && canAccess('company') && <CompanyInfoEditor />}
          {activeTab === 'templates' && canAccess('templates') && <MessageTemplates />}
          {activeTab === 'learning' && canAccess('learning') && <LearningCenter />}
          {activeTab === 'hr' && (isAdmin || (isRestrictedAdmin && session.canManageHr)) && <RolesManager session={session} />}
          {activeTab === 'tardySync' && canAccess('tardySync') && <TardySyncSettings session={session} />}
          {activeTab === 'teamsSync' && canAccess('teamsSync') && <TeamsSyncSettings session={session} />}
          {activeTab === 'conversations' && <ConversationsInbox session={session} openRequest={notificationOpen} onThreadOpened={refreshUnreadCounts} />}
          {activeTab === 'socialchats' && <SocialMediaChats session={session} openRequest={notificationOpen} onThreadOpened={refreshUnreadCounts} />}
          {activeTab === 'calllogs' && <CallLog session={session} />}
          {activeTab === 'interviews' && <InterviewScheduler session={session} />}
          {activeTab === 'leads' && <LeadsViewer session={session} />}
          {activeTab === 'outcomeTracker' && <OutcomeTracker session={session} />}
          {activeTab === 'tardy' && <TardyReport session={session} />}
          {activeTab === 'cvdatabase' && <CvDatabase session={session} />}
          {activeTab === 'referrals' && <ReferralsViewer session={session} />}
          {activeTab === 'evaluation' && <InterviewEvaluationForm session={session} />}
        </div>
      </div>
    </div>
  );
}
