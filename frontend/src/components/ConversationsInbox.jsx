import { useEffect, useRef, useState } from 'react';
import { apiFetch } from '../api.js';
import * as callClient from '../callClient.js';
import Icon from './Icon.jsx';
import { formatDateTime } from '../timeFormat.js';

const POLL_MS = 1500; // "real time" here means frequent polling, not a websocket
const OFFICES = ['Faisalabad', 'Lahore', 'Islamabad'];
const NEAR_BOTTOM_PX = 60;

const formatTime = formatDateTime;

function contactLabel(c) {
  return c.name || c.username || c.contactId;
}

function officeQuery(office) {
  return `?office=${encodeURIComponent(office)}`;
}

// Instagram/Messenger chats only ever land here once escalated to HR (see
// conversation/flowEngine.js STAGES.HR_CITY_SELECT) - since one office's
// inbox can now be a mix of WhatsApp and those, a small badge makes it clear
// which platform a reply will actually go out on.
const CHANNEL_BADGES = { messenger: 'FB', instagram: 'IG' };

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
// Legacy messages logged before the switch away from Google Drive previews
// still use drive.google.com links - kept working here for backward compat.
const DRIVE_IMAGE_URL_RE = /drive\.google\.com\/thumbnail\?id=/;
const DRIVE_LINK_RE = /^https:\/\/drive\.google\.com\//;
// Current chat media: served from our own backend (see routes/media.js),
// not Drive - `type=image|document` in the query tells us how to render it.
const OWN_MEDIA_RE = /^\/api\/media\/[^?]+\?(.*)$/;

// Renders message text with any bare URLs turned into clickable links,
// without touching the surrounding plain text - a candidate's message stays
// exactly "as is", links just become tappable inside it.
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
  if (DRIVE_IMAGE_URL_RE.test(message)) {
    return (
      <a href={message.replace('&sz=w800', '')} target="_blank" rel="noreferrer">
        <img
          src={message}
          alt="attachment"
          style={{ maxWidth: '100%', maxHeight: 260, borderRadius: 8, display: 'block' }}
        />
      </a>
    );
  }
  if (DRIVE_LINK_RE.test(message)) {
    return (
      <a href={message} target="_blank" rel="noreferrer">📎 View attachment</a>
    );
  }
  return <Linkified text={message} />;
}

// WhatsApp-style delivery ticks for our own outbound messages - status is
// updated live via Meta's `statuses` webhook (see routes/webhook.js /
// conversation/state.js updateMessageStatus), so this just reflects
// whatever's currently stored for that message_logs row.
function MessageTicks({ status, statusDetail }) {
  if (status === 'read') return <span style={{ color: '#53bdeb' }}>✓✓</span>;
  if (status === 'delivered') return <span className="muted">✓✓</span>;
  if (status === 'failed') {
    return (
      <span style={{ color: 'var(--danger)' }} title={statusDetail || 'Failed to deliver'}>⚠</span>
    );
  }
  if (status === 'sent') return <span className="muted">✓</span>;
  return null; // status not yet known (e.g. sent before this feature existed)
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

export default function ConversationsInbox({ session, openRequest, onThreadOpened }) {
  const isAdmin = session?.role === 'admin';
  const isRestrictedAdmin = session?.role === 'restricted_admin';
  // A restricted_admin gets a dropdown too, just scoped to its permitted
  // offices instead of all 3 - true HR (office role) never gets one at all.
  const hasOfficeChoice = isAdmin || isRestrictedAdmin;
  const officeChoices = isAdmin ? OFFICES : session?.offices || [];
  // A view-only restricted_admin (canReply: false) can see chats but never
  // send/take-over/call - the server enforces this too (requireReplyAllowed),
  // this just keeps the compose UI from being shown at all in that case.
  const canReply = !isRestrictedAdmin || session.canReply !== false;
  const [office, setOffice] = useState(isAdmin ? OFFICES[0] : isRestrictedAdmin ? officeChoices[0] || '' : session.office);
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
  const [showNumber, setShowNumber] = useState(false);
  const [callPermission, setCallPermission] = useState(null); // { status, isPermanent, expiresAt }
  const [callingEnabled, setCallingEnabled] = useState(false);
  const [requestingPermission, setRequestingPermission] = useState(false);
  const [recording, setRecording] = useState(false);
  const [search, setSearch] = useState('');
  // 'all' | 'scheduled' | 'unscheduled' - "scheduled" means this contact's
  // matching lead (same phone/office - see conversationsAdmin.js
  // rowToConversation) has an interview_date on file. Local/client-side
  // only, no server round trip - the office's conversation list already
  // carries `scheduled` on every row.
  const [scheduleFilter, setScheduleFilter] = useState('all');
  const fileInputRef = useRef(null);
  const mediaRecorderRef = useRef(null);
  const wantsAutoCallRef = useRef(null); // contactId to auto-call once its permission is granted
  const selectedConvRef = useRef(null);
  // Set right before a notification deep-link programmatically changes
  // `office` (see the openRequest effect below), so the "switching office
  // clears the selected contact" effect just below skips its reset exactly
  // once instead of immediately wiping out the contact the deep-link just
  // selected.
  const skipNextOfficeResetRef = useRef(false);
  const threadEndRef = useRef(null);
  const threadContainerRef = useRef(null);
  const wasAtBottomRef = useRef(true);

  useEffect(() => {
    let cancelled = false;
    function poll() {
      apiFetch(`/admin/conversations${officeQuery(office)}`)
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

  // Switching office (admin only) or contact means no conversation is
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
  // a specific contact's thread, switching office first if the contact
  // belongs to a different one than currently viewed. `openRequest.token`
  // changes on every click (even re-clicking the same notification), so
  // this always re-fires.
  useEffect(() => {
    if (!openRequest || openRequest.kind !== 'conversations') return;
    if (openRequest.office && openRequest.office !== office) {
      skipNextOfficeResetRef.current = true;
      setOffice(openRequest.office);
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
      // Only the initial open marks the thread read; background polls don't.
      const markRead = req === 1 ? '' : '&markRead=0';
      apiFetch(`/admin/conversations/${encodeURIComponent(selected)}/messages${officeQuery(office)}${markRead}`)
        .then((data) => {
          // Ignore a slow older poll that resolves after a newer one.
          if (cancelled || req < lastApplied) return;
          lastApplied = req;
          setThread(data.messages);
          // Immediately refetch unread counts when first opening a thread,
          // so the badge updates instantly instead of waiting up to 3s for
          // the next scheduled poll. This makes switching conversations feel
          // responsive rather than laggy.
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

  // Only auto-scroll to the latest message if the reader was already near
  // the bottom - otherwise someone scrolling up to read older messages gets
  // yanked back down on every poll, which is what was happening before.
  useEffect(() => {
    if (wasAtBottomRef.current) {
      threadEndRef.current?.scrollIntoView({ block: 'end' });
    }
  }, [thread]);

  // Opening a different conversation should always start at the latest
  // message, regardless of where the previous one was scrolled to.
  useEffect(() => {
    wasAtBottomRef.current = true;
    setShowNumber(false);
    wantsAutoCallRef.current = null; // don't auto-call a contact HR has since navigated away from
    setError(null);
  }, [selected]);

  // Discard any in-progress voice note on contact switch or unmount, so the
  // mic is released and nothing gets sent to the previous contact.
  useEffect(() => {
    return () => {
      const r = mediaRecorderRef.current;
      mediaRecorderRef.current = null;
      if (r && r.state !== 'inactive') {
        r.onstop = null;
        try { r.stop(); } catch { /* already stopped */ }
        r.stream.getTracks().forEach((t) => t.stop());
        setRecording(false);
      }
    };
  }, [selected]);

  // Applies a fresh permission status for `contactId`, from either the WS
  // push or the poll below, and - if this contact is the one HR is
  // currently waiting to auto-call - places the call the instant "granted"
  // is observed, from whichever path noticed it first.
  // Hides the Call/Request-Permission button entirely when calling isn't
  // actually turned on for this office (e.g. while waiting on Meta's
  // payment-method eligibility check) - no point showing a control that
  // will just fail, and it disappears/reappears automatically as calling
  // gets toggled off/on, with nothing to remember to re-add later.
  useEffect(() => {
    apiFetch(`/admin/offices/${encodeURIComponent(office)}/calling-enabled`)
      .then((data) => setCallingEnabled(!!data.enabled))
      .catch(() => setCallingEnabled(false));
  }, [office]);

  function applyPermissionUpdate(contactId, data) {
    if (contactId !== selected) return;
    setCallPermission(data);
    if (data.status === 'granted' && wantsAutoCallRef.current === contactId) {
      wantsAutoCallRef.current = null;
      callClient.startCall(contactId, office, contactLabel(selectedConvRef.current));
    }
  }

  // Polled as a safety net alongside the WS push below - a WebSocket message
  // broadcast while this tab's connection happens to be reconnecting (a
  // brief network blip, dev-server proxy hiccup, etc.) is simply lost with
  // no replay, so relying on the WS push alone can leave the button showing
  // a stale "Waiting to call…" indefinitely. This closes that gap within a
  // few seconds regardless of what happened to the WS connection.
  useEffect(() => {
    if (!selected) {
      setCallPermission(null);
      return;
    }
    let cancelled = false;
    function poll() {
      apiFetch(`/admin/conversations/${encodeURIComponent(selected)}/call-permission${officeQuery(office)}`)
        .then((data) => !cancelled && applyPermissionUpdate(selected, data))
        .catch(() => {});
    }
    poll();
    const id = setInterval(poll, 3000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, office]);

  useEffect(() => {
    return callClient.subscribe((msg) => {
      if (msg.type === 'call_permission_updated') {
        applyPermissionUpdate(msg.contactId, { status: msg.status, isPermanent: msg.isPermanent, expiresAt: msg.expiresAt });
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, office]);

  // A single "Call" button covers both cases WhatsApp actually allows:
  //  - permission already granted -> calls immediately, no extra step
  //  - not granted yet -> WhatsApp REQUIRES the candidate's explicit consent
  //    before any business-initiated call can go through (Meta blocks it
  //    server-side otherwise, regardless of what this dashboard does) - so
  //    this sends that request silently in the background and calls
  //    automatically the instant the candidate accepts, instead of making HR
  //    click "Request Permission" and then "Call" separately.
  async function handleCallClick() {
    if (callPermission?.status === 'granted') {
      callClient.startCall(selected, office, contactLabel(selectedConv));
      return;
    }
    if (callPermission?.status === 'pending') return; // already waiting on a request
    setRequestingPermission(true);
    setError(null);
    try {
      await apiFetch(`/admin/conversations/${encodeURIComponent(selected)}/call-permission/request${officeQuery(office)}`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setCallPermission({ status: 'pending', isPermanent: false, expiresAt: null });
      wantsAutoCallRef.current = selected; // call automatically once accepted
    } catch (err) {
      setError(err.message);
    } finally {
      setRequestingPermission(false);
    }
  }

  function handleThreadScroll() {
    const el = threadContainerRef.current;
    if (!el) return;
    wasAtBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
  }

  const selectedConv = conversations.find((c) => c.contactId === selected);
  selectedConvRef.current = selectedConv;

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
      await apiFetch(`/admin/conversations/${encodeURIComponent(contactId)}/takeover${officeQuery(office)}`, {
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
      await apiFetch(`/admin/conversations/${encodeURIComponent(selected)}/reply${officeQuery(office)}`, {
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
      await apiFetch(`/admin/conversations/${encodeURIComponent(selected)}/reply-media${officeQuery(office)}`, {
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

  async function toggleRecording() {
    if (recording) {
      mediaRecorderRef.current?.stop(); // onstop below uploads the recorded blob
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      // Whatever format the browser records in (typically audio/webm on
      // Chrome), the backend transcodes to WhatsApp-compatible Ogg Opus
      // before sending - see services/audioTranscode.js - so there's no
      // need to fight the browser over MediaRecorder's mimeType here.
      const recorder = new MediaRecorder(stream);
      const chunks = [];
      recorder.ondataavailable = (e) => e.data.size > 0 && chunks.push(e.data);
      recorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        setRecording(false);
        const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
        await sendFile(new File([blob], 'voice-note.webm', { type: blob.type }));
      };
      mediaRecorderRef.current = recorder;
      recorder.start();
      setRecording(true);
    } catch (err) {
      setError(err.message || 'Microphone access was denied.');
    }
  }

  return (
    <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '8px 14px', borderBottom: '1px solid var(--border)' }}>
        {hasOfficeChoice ? (
          <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <strong>Office:</strong>
            <select value={office} onChange={(e) => setOffice(e.target.value)}>
              {officeChoices.map((o) => (
                <option key={o} value={o}>{o}</option>
              ))}
            </select>
          </label>
        ) : (
          <strong>{office} — WhatsApp Chats</strong>
        )}
      </div>

      <div style={{ display: 'flex', height: '75vh', minHeight: 520 }}>
        <div style={{ width: 220, borderRight: '1px solid var(--border)', display: 'flex', flexDirection: 'column', flexShrink: 0 }}>
          <div style={{ padding: 8, borderBottom: '1px solid var(--border)' }}>
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search name or number…"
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
                  : `No conversations yet for ${office}.`}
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
                  <strong
                    onClick={() => selectedConv.name && setShowNumber((v) => !v)}
                    style={selectedConv.name ? { cursor: 'pointer' } : undefined}
                    title={selectedConv.name ? 'Click to show/hide phone number' : undefined}
                  >
                    {contactLabel(selectedConv)}
                  </strong>
                  {CHANNEL_BADGES[selectedConv.channel] && (
                    <span className={`badge ${selectedConv.channel}`} style={{ fontSize: 10 }}>{CHANNEL_BADGES[selectedConv.channel]}</span>
                  )}
                  {selectedConv.name && showNumber && (
                    <span className="muted" style={{ fontSize: 12, fontWeight: 700 }}>{selectedConv.contactId}</span>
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
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                  {canReply && callingEnabled && selectedConv.channel === 'whatsapp' && (
                    <button
                      className="secondary"
                      style={{ flexShrink: 0, whiteSpace: 'nowrap', fontWeight: 700, minWidth: 155 }}
                      onClick={handleCallClick}
                      disabled={requestingPermission || callPermission?.status === 'pending'}
                      title={
                        callPermission?.status === 'granted'
                          ? 'Call now'
                          : callPermission?.status === 'pending'
                          ? "Waiting for the candidate to accept - will call automatically once they do"
                          : "WhatsApp requires the candidate's consent before a call - this requests it, then calls automatically the moment they accept"
                      }
                    >
                      {callPermission?.status === 'granted'
                        ? '📞 Call'
                        : callPermission?.status === 'pending'
                        ? 'Waiting to call…'
                        : requestingPermission
                        ? 'Requesting…'
                        : '📞 Call'}
                    </button>
                  )}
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
                    This account has view-only access to conversations - you can read chats here, but can't send
                    messages, take over from the bot, or place/answer calls.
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
                        disabled={attaching || recording}
                        style={{ color: '#000', display: 'flex', alignItems: 'center' }}
                      >
                        {attaching ? 'Sending…' : <Icon name="paperclip" size={16} />}
                      </button>
                      {selectedConv.channel === 'whatsapp' && (
                        <button
                          type="button"
                          title={recording ? 'Stop recording and send' : 'Record a voice note'}
                          onClick={toggleRecording}
                          disabled={attaching}
                          style={{ color: '#000', display: 'flex', alignItems: 'center', gap: 5, background: recording ? 'var(--danger)' : undefined }}
                        >
                          <Icon name={recording ? 'stop' : 'mic'} size={16} />
                          {recording && 'Stop'}
                        </button>
                      )}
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
