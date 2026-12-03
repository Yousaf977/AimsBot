import { useEffect, useRef, useState } from 'react';
import { apiFetch } from '../api.js';
import Icon from './Icon.jsx';
import { formatDateTime } from '../timeFormat.js';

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
const NEAR_BOTTOM_PX = 60;
const OFFICES = ['Faisalabad', 'Lahore', 'Islamabad'];
const formatTime = formatDateTime;
const CHANNEL_BADGES = { messenger: 'FB', instagram: 'IG' };

function cityQuery(city) {
  return city ? `?city=${encodeURIComponent(city)}` : '';
}

function contactLabel(c) {
  return c.name || c.username || c.contactId;
}

function ContactRow({ c, active, onClick }) {
  const channelBadge = CHANNEL_BADGES[c.channel];
  return (
    <div
      onClick={onClick}
      className={c.escalationPending ? 'escalation-pulse' : ''}
      style={{
        padding: '10px 12px',
        borderBottom: '1px solid var(--border)',
        borderLeft: c.escalationPending ? '4px solid var(--danger)' : '4px solid transparent',
        cursor: 'pointer',
        background: active ? 'var(--accent-soft)' : 'transparent',
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
        <strong style={{ fontSize: 14, display: 'flex', alignItems: 'center', gap: 6 }}>
          {contactLabel(c)}
          {channelBadge && <span className={`badge ${c.channel}`} style={{ fontSize: 9 }}>{channelBadge}</span>}
        </strong>
        {c.escalationPending ? (
          <span className="badge error" style={{ fontSize: 10 }}>🆘 NEEDS HR</span>
        ) : (
          c.humanTakeover && <span className="badge error" style={{ fontSize: 10 }}>HUMAN</span>
        )}
      </div>
      <div className="muted" style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginTop: 4 }}>
        {c.lastDirection === 'out' ? '↳ ' : ''}{c.lastMessage || ''}
      </div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 2 }}>
        <span className="muted" style={{ fontSize: 11 }}>{formatTime(c.lastTs)}</span>
        {c.scheduled && (
          <span className="badge success" style={{ fontSize: 9 }} title={`Interview scheduled: ${formatTime(c.interviewDate)}`}>
            📅 Scheduled
          </span>
        )}
      </div>
    </div>
  );
}

const URL_RE = /(https?:\/\/[^\s]+)/g;
const OWN_MEDIA_RE = /^\/api\/media\/[^?]+\?(.*)$/;

function Linkified({ text }) {
  const parts = text.split(URL_RE);
  return parts.map((part, i) =>
    URL_RE.test(part) ? (
      // eslint-disable-next-line react/jsx-key
      <a key={i} href={part} target="_blank" rel="noreferrer">{part}</a>
    ) : (
      <span key={i}>{part}</span>
    )
  );
}

function MessageContent({ message }) {
  const ownMediaMatch = OWN_MEDIA_RE.exec(message);
  if (ownMediaMatch) {
    const params = new URLSearchParams(ownMediaMatch[1]);
    if (params.get('type') === 'image') {
      return (
        <a href={message} target="_blank" rel="noreferrer">
          <img
            src={message}
            alt="attachment"
            style={{ maxWidth: '100%', maxHeight: 260, borderRadius: 8, display: 'block' }}
          />
        </a>
      );
    }
    if (params.get('type') === 'audio') {
      return <audio controls src={message} style={{ maxWidth: '100%', height: 36 }} />;
    }
    return (
      <a href={message} target="_blank" rel="noreferrer">📎 {params.get('name') || 'View attachment'}</a>
    );
  }
  return <Linkified text={message} />;
}

function MessageTicks({ status, statusDetail }) {
  if (status === 'read') return <span style={{ color: '#53bdeb' }}>✓✓</span>;
  if (status === 'delivered') return <span className="muted">✓✓</span>;
  if (status === 'failed') {
    return (
      <span style={{ color: 'var(--danger)' }} title={statusDetail || 'Failed to deliver'}>⚠</span>
    );
  }
  if (status === 'sent') return <span className="muted">✓</span>;
  return null;
}

function Bubble({ msg }) {
  const isOut = msg.direction === 'out';
  return (
    <div style={{ display: 'flex', justifyContent: isOut ? 'flex-end' : 'flex-start', marginBottom: 8 }}>
      <div
        style={{
          maxWidth: '70%',
          padding: '8px 12px',
          borderRadius: 10,
          background: isOut ? 'var(--accent-soft)' : '#f1f3f6',
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
          overflowWrap: 'anywhere',
          fontSize: 13.5,
        }}
      >
        <MessageContent message={msg.message} />
        {isOut && msg.status === 'failed' && (
          <div className="status-line error" style={{ fontSize: 11, marginTop: 4 }}>
            ⚠ {msg.status_detail || 'Failed to deliver'}
          </div>
        )}
        <div
          className="muted"
          style={{ fontSize: 10, marginTop: 4, textAlign: isOut ? 'right' : 'left', display: 'flex', justifyContent: isOut ? 'flex-end' : 'flex-start', gap: 5 }}
        >
          <span>{formatTime(msg.ts)}</span>
          {isOut && <MessageTicks status={msg.status} statusDetail={msg.status_detail} />}
        </div>
      </div>
    </div>
  );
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
  const [selected, setSelected] = useState(null);
  const [thread, setThread] = useState([]);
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
  const [search, setSearch] = useState('');
  const [scheduleFilter, setScheduleFilter] = useState('all');
  const fileInputRef = useRef(null);
  const threadEndRef = useRef(null);
  const threadContainerRef = useRef(null);
  const wasAtBottomRef = useRef(true);
  // Set right before a notification deep-link programmatically changes
  // `office` (see the openRequest effect below), so the "switching office
  // clears the selected contact" effect just below skips its reset exactly
  // once instead of immediately wiping out the contact the deep-link just
  // selected.
  const skipNextOfficeResetRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    function poll() {
      apiFetch(`/admin/social-chats${cityQuery(office)}`)
        .then((data) => !cancelled && setConversations(data.conversations))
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
    if (!selected) return;
    let cancelled = false;
    let isFirstLoad = true;
    let reqSeq = 0;
    let lastApplied = 0;
    function poll() {
      const req = ++reqSeq;
      apiFetch(`/admin/social-chats/${encodeURIComponent(selected)}/messages${cityQuery(office)}`)
        .then((data) => {
          // Ignore a slow older poll that resolves after a newer one.
          if (cancelled || req < lastApplied) return;
          lastApplied = req;
          setThread(data.messages);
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
    if (wasAtBottomRef.current) {
      threadEndRef.current?.scrollIntoView({ block: 'end' });
    }
  }, [thread]);

  useEffect(() => {
    wasAtBottomRef.current = true;
    setError(null);
  }, [selected]);

  function handleThreadScroll() {
    const el = threadContainerRef.current;
    if (!el) return;
    wasAtBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
  }

  const selectedConv = conversations.find((c) => c.contactId === selected);

  const filteredConversations = (() => {
    let list = conversations;
    if (scheduleFilter === 'scheduled') list = list.filter((c) => c.scheduled);
    else if (scheduleFilter === 'unscheduled') list = list.filter((c) => !c.scheduled);
    const q = search.trim().toLowerCase();
    if (!q) return list;
    return list.filter((c) => (c.name || '').toLowerCase().includes(q) || c.contactId.toLowerCase().includes(q));
  })();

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
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }

  return (
    <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '8px 14px', borderBottom: '1px solid var(--border)' }}>
        {hasOfficeChoice ? (
          <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <strong>Office:</strong>
            <select value={office} onChange={(e) => setOffice(e.target.value)}>
              <option value="">All Offices</option>
              {officeChoices.map((o) => (
                <option key={o} value={o}>{o}</option>
              ))}
            </select>
          </label>
        ) : (
          <strong>{session.office} — Instagram &amp; Messenger Applicants</strong>
        )}
      </div>
      <div style={{ display: 'flex', height: '75vh', minHeight: 520 }}>
        <div style={{ width: 220, borderRight: '1px solid var(--border)', display: 'flex', flexDirection: 'column', flexShrink: 0 }}>
          <div style={{ padding: 8, borderBottom: '1px solid var(--border)' }}>
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search name or id…"
              style={{ width: '100%', fontSize: 13, padding: '5px 8px' }}
            />
          </div>
          <div style={{ display: 'flex', gap: 4, padding: '0 8px 8px', borderBottom: '1px solid var(--border)' }}>
            {[
              { key: 'all', label: 'All' },
              { key: 'scheduled', label: 'Scheduled' },
              { key: 'unscheduled', label: 'Unscheduled' },
            ].map((f) => (
              <button
                key={f.key}
                className="secondary"
                onClick={() => setScheduleFilter(f.key)}
                style={{
                  flex: 1,
                  fontSize: 11.5,
                  padding: '4px 6px',
                  ...(scheduleFilter === f.key
                    ? { background: 'var(--accent)', color: '#fff', borderColor: 'var(--accent)' }
                    : {}),
                }}
              >
                {f.label}
              </button>
            ))}
          </div>
          <div style={{ overflowY: 'auto', overflowX: 'hidden', flex: 1 }}>
            {filteredConversations.length === 0 && (
              <p className="muted" style={{ padding: 12 }}>
                {search
                  ? 'No matching chats.'
                  : scheduleFilter === 'scheduled'
                  ? 'No scheduled chats yet.'
                  : scheduleFilter === 'unscheduled'
                  ? 'No unscheduled chats.'
                  : 'No one has applied via Instagram/Messenger to this office yet.'}
              </p>
            )}
            {filteredConversations.map((c) => (
              <ContactRow key={c.contactId} c={c} active={c.contactId === selected} onClick={() => setSelected(c.contactId)} />
            ))}
          </div>
        </div>

        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0, overflow: 'hidden' }}>
          {!selectedConv && (
            <div className="muted" style={{ margin: 'auto', textAlign: 'center' }}>Select a conversation to view it live.</div>
          )}

          {selectedConv && (
            <>
              <div
                style={{
                  padding: '10px 14px',
                  borderBottom: '1px solid var(--border)',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <strong>{contactLabel(selectedConv)}</strong>
                  {CHANNEL_BADGES[selectedConv.channel] && (
                    <span className={`badge ${selectedConv.channel}`} style={{ fontSize: 10 }}>{CHANNEL_BADGES[selectedConv.channel]}</span>
                  )}
                  {canReply && (
                    <button
                      className="secondary"
                      title={selectedConv.humanTakeover ? 'Bot is paused - click to hand back to the bot' : 'Bot is active - click to take over as human'}
                      onClick={toggleTakeover}
                    >
                      {selectedConv.humanTakeover ? 'Human' : 'Bot'}
                    </button>
                  )}
                </div>
                {isAdmin && (
                  <button
                    style={{ flexShrink: 0, display: 'flex', alignItems: 'center', color: '#fff', background: 'var(--danger)' }}
                    onClick={deleteConversation}
                    title="Permanently delete this entire conversation"
                  >
                    <Icon name="trash" size={16} />
                  </button>
                )}
              </div>

              <div
                ref={threadContainerRef}
                onScroll={handleThreadScroll}
                style={{ flex: 1, overflowY: 'auto', overflowX: 'hidden', padding: 14 }}
              >
                {thread.map((m) => (
                  <Bubble key={m.id} msg={m} />
                ))}
                <div ref={threadEndRef} />
              </div>

              <div style={{ borderTop: '1px solid var(--border)', padding: 10 }}>
                {!canReply ? (
                  <p className="muted" style={{ margin: 0, fontSize: 13 }}>
                    This account has view-only access to social chats - you can read chats here, but can't send
                    messages or take over from the bot.
                  </p>
                ) : selectedConv.humanTakeover ? (
                  <>
                    <div className="button-row" style={{ marginTop: 0 }}>
                      <textarea
                        rows={2}
                        style={{ flex: 1, minWidth: 0 }}
                        value={draft}
                        onChange={(e) => setDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.shiftKey) {
                            e.preventDefault();
                            sendReply();
                          }
                        }}
                        placeholder="Reply as a human agent…"
                      />
                      <input
                        ref={fileInputRef}
                        type="file"
                        accept="image/*,.pdf,.doc,.docx"
                        style={{ display: 'none' }}
                        onChange={(e) => sendFile(e.target.files?.[0])}
                      />
                      <button
                        type="button"
                        title="Attach an image or document"
                        onClick={() => fileInputRef.current?.click()}
                        disabled={attaching}
                        style={{ color: '#000', display: 'flex', alignItems: 'center' }}
                      >
                        {attaching ? 'Sending…' : <Icon name="paperclip" size={16} />}
                      </button>
                      <button onClick={sendReply} disabled={sending || !draft.trim()}>
                        {sending ? 'Sending…' : 'Send'}
                      </button>
                    </div>
                  </>
                ) : (
                  <p className="muted" style={{ margin: 0, fontSize: 13 }}>
                    Bot is handling this conversation. Turn on "Human takeover" above to reply yourself — the bot
                    stays silent here until you turn it back off.
                  </p>
                )}
                {error && <p className="status-line error">{error}</p>}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
