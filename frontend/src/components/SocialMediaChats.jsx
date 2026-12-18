import { useEffect, useRef, useState } from 'react';
import { apiFetch } from '../api.js';
import ChatWorkspace, { OfficePicker, contactLabel } from './ChatWorkspace.jsx';

// Instagram/Messenger inbox, scoped by `completed_city` - the living city a
// candidate picks and finishes applying under, via the same apply flow every
// channel shares (see conversation/flowEngine.js finalizeApplication and
// services/conversationsAdmin.js listSocialConversations). A chat that
// hasn't finished applying yet (completed_city still NULL - an ordinary FAQ
// conversation, or mid-application) belongs to no office yet, so only a true
// root admin (unscoped) sees it here.
// Office-scoped exactly like ConversationsInbox.jsx: an HR (office) account
// is always locked to its own office (a real cross-office leak was found and
// fixed - Faisalabad HR could previously see an Islamabad-bound chat); an
// admin/restricted_admin gets the same office dropdown as Conversations, plus
// an "All Offices" choice (unlike Conversations, the backend already
// supports a true merged/unscoped view here - see routes/admin.js
// resolveOfficeScopeFor - so there's no reason to force picking just one).
// This is a close structural copy of ConversationsInbox.jsx with what
// doesn't apply removed: no Call button, no voice-note mic (Instagram/
// Messenger don't support either).

const POLL_MS = 1500;
const OFFICES = ['Faisalabad', 'Lahore', 'Islamabad'];

function cityQuery(city) {
  return city ? `?city=${encodeURIComponent(city)}` : '';
}

export default function SocialMediaChats({ session, openRequest, onThreadOpened }) {
  const isAdmin = session?.role === 'admin';
  const isRestrictedAdmin = session?.role === 'restricted_admin';
  // A restricted_admin gets a dropdown too, just scoped to its permitted
  // offices instead of all 3 - true HR (office role) never gets one at all,
  // it's always locked server-side to its own office regardless.
  const hasOfficeChoice = isAdmin || isRestrictedAdmin;
  const officeChoices = isAdmin ? OFFICES : session?.offices || [];
  // '' means "All Offices" - a true merged/unscoped view, only meaningful
  // for admin/restricted_admin (see routes/admin.js resolveOfficeScopeFor).
  const [office, setOffice] = useState('');
  // A view-only restricted_admin (canReply: false) can see chats but never
  // send/take-over - same rule as ConversationsInbox.jsx, enforced server-side too.
  const canReply = !isRestrictedAdmin || session.canReply !== false;
  const [conversations, setConversations] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [selected, setSelected] = useState(null);
  const [thread, setThread] = useState([]);
  const [threadLoaded, setThreadLoaded] = useState(false);
  // Reply drafts are kept per contact so a half-typed reply never follows HR
  // to a different candidate.
  const [drafts, setDrafts] = useState({});
  const draftKey = `${office}|${selected}`;
  const draft = drafts[draftKey] || '';
  const setDraft = (value) => setDrafts((d) => ({ ...d, [draftKey]: value }));
  const sendingRef = useRef(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState(null);
  const [attaching, setAttaching] = useState(false);
  // Set right before a notification deep-link programmatically changes
  // `office` (see the openRequest effect below), so the "switching office
  // clears the selected contact" effect just below skips its reset exactly
  // once instead of immediately wiping out the contact the deep-link just
  // selected.
  const skipNextOfficeResetRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    setLoaded(false);
    setConversations([]);
    function poll() {
      apiFetch(`/admin/social-chats${cityQuery(office)}`)
        .then((data) => {
          if (cancelled) return;
          setConversations(data.conversations);
          setLoaded(true);
        })
        .catch(() => {});
    }
    poll();
    const id = setInterval(poll, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [office]);

  // Switching office (admin/restricted_admin only) means no conversation is
  // selected yet in the new context - except right after a notification
  // deep-link intentionally changed both together (see below).
  useEffect(() => {
    if (skipNextOfficeResetRef.current) {
      skipNextOfficeResetRef.current = false;
      return;
    }
    setSelected(null);
    setThread([]);
  }, [office]);

  // Deep-link from the notification bell (see App.jsx) - jumps straight to
  // a specific contact's thread. Resets the office filter to "All Offices"
  // first, since a stale single-city filter could otherwise block fetching
  // a contact from a different city entirely. `openRequest.token` changes
  // on every click (even re-clicking the same notification), so this
  // always re-fires.
  useEffect(() => {
    if (!openRequest || openRequest.kind !== 'social') return;
    if (office !== '') {
      skipNextOfficeResetRef.current = true;
      setOffice('');
    }
    setSelected(openRequest.contactId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openRequest?.token]);

  useEffect(() => {
    // Don't show the previous contact's bubbles under the new header.
    setThread([]);
    setThreadLoaded(false);
    if (!selected) return;
    let cancelled = false;
    let isFirstLoad = true;
    let reqSeq = 0;
    let lastApplied = 0;
    function poll() {
      const req = ++reqSeq;
      // Only the initial open marks the thread read; background polls don't.
      const query = new URLSearchParams({ ...(office ? { city: office } : {}), ...(req > 1 ? { markRead: '0' } : {}) });
      apiFetch(`/admin/social-chats/${encodeURIComponent(selected)}/messages?${query}`)
        .then((data) => {
          // Ignore a slow older poll that resolves after a newer one.
          if (cancelled || req < lastApplied) return;
          lastApplied = req;
          setThread(data.messages);
          setThreadLoaded(true);
          if (isFirstLoad && onThreadOpened) {
            isFirstLoad = false;
            onThreadOpened();
          }
        })
        .catch(() => {});
    }
    poll();
    const id = setInterval(poll, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected]);

  useEffect(() => {
    setError(null);
  }, [selected]);

  const selectedConv = conversations.find((c) => c.contactId === selected);

  async function toggleTakeover() {
    const next = !selectedConv.humanTakeover;
    const contactId = selected;
    setError(null);
    try {
      await apiFetch(`/admin/social-chats/${encodeURIComponent(contactId)}/takeover${cityQuery(office)}`, {
        method: 'POST',
        body: JSON.stringify({ enabled: next }),
      });
      setConversations((prev) => prev.map((c) => (c.contactId === contactId ? { ...c, humanTakeover: next } : c)));
    } catch (err) {
      setError(err.message);
    }
  }

  async function deleteConversation() {
    if (
      !window.confirm(
        `Permanently delete this entire conversation with ${contactLabel(selectedConv)}? This also deletes their application (Leads/Scheduled Interviews/Analytics Dashboard). This cannot be undone.`
      )
    )
      return;
    try {
      await apiFetch(`/admin/conversations/${encodeURIComponent(selected)}`, { method: 'DELETE' });
      setConversations((prev) => prev.filter((c) => c.contactId !== selected));
      setSelected(null);
      setThread([]);
    } catch (err) {
      setError(err.message);
    }
  }

  async function sendReply() {
    // Ref guard: a fast double Enter must not send the same reply twice.
    if (sendingRef.current || !draft.trim()) return;
    sendingRef.current = true;
    const key = draftKey;
    const sentDraft = draft;
    setSending(true);
    setError(null);
    try {
      await apiFetch(`/admin/social-chats/${encodeURIComponent(selected)}/reply${cityQuery(office)}`, {
        method: 'POST',
        body: JSON.stringify({ text: sentDraft.trim() }),
      });
      // Only clear if HR hasn't typed more while the send was in flight.
      setDrafts((d) => (d[key] === sentDraft ? { ...d, [key]: '' } : d));
    } catch (err) {
      setError(err.message);
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }

  async function sendFile(file) {
    if (!file) return;
    setAttaching(true);
    setError(null);
    try {
      const form = new FormData();
      form.append('file', file);
      await apiFetch(`/admin/social-chats/${encodeURIComponent(selected)}/reply-media${cityQuery(office)}`, {
        method: 'POST',
        body: form,
      });
    } catch (err) {
      setError(err.message);
    } finally {
      setAttaching(false);
    }
  }

  return (
    <ChatWorkspace
      conversations={conversations}
      loaded={loaded}
      selectedId={selected}
      onSelect={setSelected}
      officeControl={
        <OfficePicker value={office} onChange={setOffice} choices={hasOfficeChoice ? officeChoices : null} allLabel="All offices" fixedLabel={`${session.office} office`} />
      }
      searchPlaceholder="Search name"
      emptyText="No Facebook or Instagram chats here yet. They appear once a candidate applies there."
      thread={thread}
      threadLoaded={threadLoaded}
      canReply={canReply}
      viewOnlyText="This account can read chats, but can't reply or take over from the bot."
      onToggleTakeover={toggleTakeover}
      composer={{ draft, setDraft, onSend: sendReply, sending, onFile: sendFile, attaching }}
      error={error}
      onDelete={isAdmin ? deleteConversation : null}
    />
  );
}
