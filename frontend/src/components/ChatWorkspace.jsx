import { useEffect, useRef, useState } from 'react';
import Icon from './Icon.jsx';
import { dayKey, formatClock, formatDateTime, formatDayLabel, formatListTime } from '../timeFormat.js';
import '../chat.css';

// The chat screen shared by Conversations (WhatsApp) and Social Media Chats:
// list of chats, the open thread, and the candidate's details. Purely the
// view - each page keeps its own data loading, sending, calling and rules.

const NEAR_BOTTOM_PX = 60;
const CHANNELS = { messenger: { short: 'FB', name: 'Facebook Messenger' }, instagram: { short: 'IG', name: 'Instagram' } };
// WhatsApp only delivers free-form replies within this long of the
// candidate's own last message.
const REPLY_WINDOW_MS = 24 * 60 * 60 * 1000;

export function contactLabel(c) {
  return c?.name || c?.username || c?.contactId || '';
}

// A person is waiting on HR: the bot handed the chat over, or HR has taken it
// and the candidate wrote last.
const needsReply = (c) => c.escalationPending || (c.humanTakeover && c.lastDirection === 'in');

const FILTERS = [
  { key: 'all', label: 'All', test: () => true, empty: null },
  { key: 'reply', label: 'Needs reply', test: needsReply, empty: 'Nobody is waiting for a reply.' },
  { key: 'scheduled', label: 'Scheduled', test: (c) => c.scheduled, empty: 'No chats with an interview booked yet.' },
  { key: 'unscheduled', label: 'Unscheduled', test: (c) => !c.scheduled, empty: 'Everyone here has an interview booked.' },
];

const APPLY_STEPS = {
  APPLY_ROLE: 'choosing a position',
  APPLY_NAME: 'giving their name',
  APPLY_PHONE: 'giving their phone number',
  APPLY_EMAIL: 'giving their email',
  APPLY_CITY: 'choosing a city',
  APPLY_CV: 'sending their CV',
  APPLY_CONFIRM: 'confirming their details',
};

// ---------------------------------------------------------------- messages

const URL_SPLIT_RE = /(https?:\/\/[^\s]+)/;
// Current chat media is served from our own backend (see routes/media.js);
// `type` in the query says how to render it. Older messages may still hold
// Google Drive links from before that existed.
const OWN_MEDIA_RE = /^\/api\/media\/[^?]+\?(.*)$/;
const DRIVE_IMAGE_RE = /drive\.google\.com\/thumbnail\?id=/;
const DRIVE_LINK_RE = /^https:\/\/drive\.google\.com\//;

function mediaOf(message) {
  const own = OWN_MEDIA_RE.exec(message || '');
  if (own) {
    const params = new URLSearchParams(own[1]);
    return { type: params.get('type') || 'document', name: params.get('name') || 'Attachment', src: message, href: message };
  }
  if (DRIVE_IMAGE_RE.test(message || '')) return { type: 'image', name: 'Photo', src: message, href: message.replace('&sz=w800', '') };
  if (DRIVE_LINK_RE.test(message || '')) return { type: 'document', name: 'Attachment', src: message, href: message };
  return null;
}

// WhatsApp shows *text* as bold; the bot's own templates use it.
function withBold(text, keyPrefix) {
  return text
    .split(/(\*[^\s*](?:[^*\n]*[^\s*])?\*)/)
    .map((part, i) => (i % 2 ? <strong key={`${keyPrefix}-${i}`}>{part.slice(1, -1)}</strong> : part));
}

function MessageText({ text }) {
  return text.split(URL_SPLIT_RE).map((part, i) =>
    i % 2 ? (
      <a key={i} href={part} target="_blank" rel="noreferrer">{part}</a>
    ) : (
      <span key={i}>{withBold(part, i)}</span>
    )
  );
}

function MessageContent({ message }) {
  const media = mediaOf(message);
  if (!media) return <MessageText text={message || ''} />;
  if (media.type === 'image') {
    return (
      <a href={media.href} target="_blank" rel="noreferrer">
        <img src={media.src} alt={media.name} className="bubble-image" />
      </a>
    );
  }
  if (media.type === 'audio') return <audio controls src={media.src} className="bubble-audio" />;
  return (
    <a href={media.href} target="_blank" rel="noreferrer" className="file-chip">
      <Icon name="file" size={18} /> <span>{media.name}</span>
    </a>
  );
}

// Delivery state of our own messages, updated live from Meta's webhook.
function Ticks({ status }) {
  if (status === 'read') return <span className="tick read" title="Read"><Icon name="checks" size={14} /></span>;
  if (status === 'delivered') return <span className="tick" title="Delivered"><Icon name="checks" size={14} /></span>;
  if (status === 'sent') return <span className="tick" title="Sent"><Icon name="check" size={13} /></span>;
  return null; // failed is spelled out in the bubble; older messages have no status
}

const GROUP_GAP_MS = 5 * 60 * 1000;

function Thread({ messages }) {
  return messages.map((m, i) => {
    const prev = messages[i - 1];
    const next = messages[i + 1];
    const newDay = !prev || dayKey(prev.ts) !== dayKey(m.ts);
    const continues = next && next.direction === m.direction && dayKey(next.ts) === dayKey(m.ts) && next.ts - m.ts < GROUP_GAP_MS;
    const out = m.direction === 'out';
    return (
      <div key={m.id} className="thread-item">
        {newDay && <div className="day-divider"><span>{formatDayLabel(m.ts)}</span></div>}
        <div className={`bubble ${out ? 'out' : 'in'} ${continues ? 'grouped' : ''}`}>
          <MessageContent message={m.message} />
          {out && m.status === 'failed' && <div className="bubble-failed">Not delivered: {m.status_detail || 'WhatsApp gave no reason'}</div>}
          <div className="bubble-meta" title={formatDateTime(m.ts)}>
            {formatClock(m.ts)} {out && <Ticks status={m.status} />}
          </div>
        </div>
      </div>
    );
  });
}

// ---------------------------------------------------------------- list

function Avatar({ c, size = 40 }) {
  const label = contactLabel(c);
  const letters = /[a-z\u0600-\u06ff]/i.test(label)
    ? label.trim().split(/\s+/).slice(0, 2).map((w) => [...w][0]).join('').toUpperCase()
    : null;
  let hash = 0;
  for (const ch of c.contactId || '') hash = (hash * 31 + ch.charCodeAt(0)) % 997;
  return (
    <span className={`avatar tone-${hash % 5}`} style={{ width: size, height: size, fontSize: size * 0.36 }} aria-hidden="true">
      {letters || <Icon name="user" size={size * 0.46} />}
      {CHANNELS[c.channel] && <i className={`channel-mark ${c.channel}`}>{CHANNELS[c.channel].short}</i>}
    </span>
  );
}

function previewText(message) {
  const media = mediaOf(message);
  if (!media) return (message || '').replace(/\*/g, '').replace(/\s+/g, ' ');
  return { image: 'Photo', audio: 'Voice note' }[media.type] || media.name;
}

function ChatRow({ c, active, onClick }) {
  const waiting = needsReply(c);
  return (
    <button type="button" className={`chat-row ${active ? 'active' : ''} ${c.unread && !active ? 'unread' : ''}`} aria-current={active || undefined} onClick={onClick}>
      <Avatar c={c} />
      <span className="chat-row-main">
        <span className="chat-row-top">
          <span className="chat-row-name">{contactLabel(c)}</span>
          <span className="chat-row-time" title={formatDateTime(c.lastTs)}>{formatListTime(c.lastTs)}</span>
        </span>
        <span className="chat-row-bottom">
          <span className="chat-row-preview">{c.lastDirection === 'out' ? 'Sent: ' : ''}{previewText(c.lastMessage)}</span>
          {c.unread && !active && <i className="unread-dot" title="New message" />}
        </span>
        {(waiting || c.humanTakeover || c.scheduled) && (
          <span className="chat-row-tags">
            {c.escalationPending ? (
              <span className="badge error escalation-pulse">Needs HR</span>
            ) : waiting ? (
              <span className="badge waiting">Needs reply</span>
            ) : (
              c.humanTakeover && <span className="badge neutral">HR replying</span>
            )}
            {c.scheduled && <span className="badge success">Interview {formatDayLabel(c.interviewDate)}</span>}
          </span>
        )}
      </span>
    </button>
  );
}

function ChatList({ conversations, loaded, selectedId, onSelect, officeControl, searchPlaceholder, emptyText }) {
  const [search, setSearch] = useState('');
  const [filterKey, setFilterKey] = useState('all');
  const filter = FILTERS.find((f) => f.key === filterKey);
  const q = search.trim().toLowerCase();
  const shown = conversations.filter(
    (c) => filter.test(c) && (!q || contactLabel(c).toLowerCase().includes(q) || c.contactId.toLowerCase().includes(q))
  );

  return (
    <section className="chat-list" aria-label="Chats">
      <div className="chat-list-head">
        {officeControl}
        <div className="chat-search">
          <Icon name="search" size={16} />
          <input type="search" aria-label={searchPlaceholder} placeholder={searchPlaceholder} value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        <div className="chat-filters" role="group" aria-label="Filter chats">
          {FILTERS.map((f) => {
            const count = conversations.filter(f.test).length;
            return (
              <button key={f.key} type="button" aria-pressed={filterKey === f.key} className={f.key === 'reply' && count > 0 ? 'has-waiting' : ''} onClick={() => setFilterKey(f.key)}>
                {f.label} <b>{count}</b>
              </button>
            );
          })}
        </div>
      </div>
      <div className="chat-rows">
        {!loaded && <p className="chat-empty">Loading chats…</p>}
        {loaded && shown.length === 0 && <p className="chat-empty">{q ? `No chat matches "${search.trim()}".` : filter.empty || emptyText}</p>}
        {shown.map((c) => (
          <ChatRow key={c.contactId} c={c} active={c.contactId === selectedId} onClick={() => onSelect(c.contactId)} />
        ))}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- composer

function Composer({ contactId, draft, setDraft, onSend, sending, onFile, attaching, recording, onToggleRecording }) {
  const textRef = useRef(null);
  const fileRef = useRef(null);

  // Grow with the text, up to the CSS max-height.
  useEffect(() => {
    const el = textRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight + 2}px`;
  }, [draft, contactId]);

  useEffect(() => {
    // Not on touch screens, where focusing pops the keyboard over the chat.
    if (window.matchMedia('(hover: hover)').matches) textRef.current?.focus();
  }, [contactId]);

  return (
    <div className="composer">
      <input
        ref={fileRef}
        type="file"
        accept="image/*,.pdf,.doc,.docx"
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = ''; // so the same file can be picked again
          onFile(file);
        }}
      />
      <button type="button" className="composer-tool" title="Send a photo or document" aria-label="Send a photo or document" onClick={() => fileRef.current?.click()} disabled={attaching || recording}>
        <Icon name="paperclip" size={19} />
      </button>
      <textarea
        ref={textRef}
        rows={1}
        aria-label="Reply"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            onSend();
          }
        }}
        placeholder={recording ? 'Recording a voice note…' : attaching ? 'Sending file…' : 'Type a reply'}
      />
      {onToggleRecording && (
        <button
          type="button"
          className={`composer-tool ${recording ? 'recording' : ''}`}
          title={recording ? 'Stop and send the voice note' : 'Record a voice note'}
          aria-label={recording ? 'Stop and send the voice note' : 'Record a voice note'}
          onClick={onToggleRecording}
          disabled={attaching}
        >
          <Icon name={recording ? 'stop' : 'mic'} size={19} />
        </button>
      )}
      <button type="button" className="composer-send" title="Send (Enter)" aria-label="Send" onClick={onSend} disabled={sending || !draft.trim()}>
        <Icon name="send" size={18} />
      </button>
    </div>
  );
}

// ---------------------------------------------------------------- details

function Detail({ label, children }) {
  return children ? (
    <div>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  ) : null;
}

function DetailsPanel({ c, thread, onClose, onDelete }) {
  const [copied, setCopied] = useState(false);
  const phone = c.channel === 'whatsapp' ? c.contactId : c.phone;
  const files = thread.map((m) => ({ id: m.id, ts: m.ts, media: mediaOf(m.message) })).filter((f) => f.media && f.media.type !== 'audio').reverse();
  const status = c.applicationCompleted
    ? 'Application complete'
    : APPLY_STEPS[c.stage]
      ? `Applying now, ${APPLY_STEPS[c.stage]}`
      : 'Has not applied yet';

  function copyPhone() {
    navigator.clipboard?.writeText(phone).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  }

  return (
    <aside className="chat-details" aria-label="Candidate details">
      <button type="button" className="secondary icon-button details-close" aria-label="Close details" onClick={onClose}><Icon name="close" size={17} /></button>
      <div className="details-top">
        <Avatar c={c} size={64} />
        <h3>{contactLabel(c)}</h3>
        <p className="muted">{status}</p>
      </div>
      <dl>
        <Detail label="Interview">{c.scheduled && formatDayLabel(c.interviewDate)}</Detail>
        <Detail label="Position">{c.position}</Detail>
        <Detail label="Phone">
          {phone && (
            <>
              {phone} <button type="button" className="text-button" onClick={copyPhone}>{copied ? 'Copied' : 'Copy'}</button>
            </>
          )}
        </Detail>
        <Detail label="Email">{c.email}</Detail>
        <Detail label="City">{c.city}</Detail>
        <Detail label="CV">{c.cvLink && <a href={c.cvLink} target="_blank" rel="noreferrer">Open CV</a>}</Detail>
        <Detail label="Writing from">{CHANNELS[c.channel]?.name || 'WhatsApp'}</Detail>
      </dl>
      {files.length > 0 && (
        <>
          <h4>Files in this chat</h4>
          <div className="details-files">
            {files.slice(0, 9).map((f) =>
              f.media.type === 'image' ? (
                <a key={f.id} href={f.media.href} target="_blank" rel="noreferrer" title={formatDateTime(f.ts)}><img src={f.media.src} alt={f.media.name} /></a>
              ) : (
                <a key={f.id} href={f.media.href} target="_blank" rel="noreferrer" className="file-chip" title={formatDateTime(f.ts)}><Icon name="file" size={16} /> <span>{f.media.name}</span></a>
              )
            )}
          </div>
        </>
      )}
      {onDelete && <button type="button" className="danger-outline" onClick={onDelete}><Icon name="trash" size={15} /> Delete chat and application</button>}
    </aside>
  );
}

// ---------------------------------------------------------------- workspace

export default function ChatWorkspace({
  conversations,
  loaded,
  selectedId,
  onSelect,
  officeControl,
  searchPlaceholder,
  emptyText,
  thread,
  threadLoaded,
  canReply,
  viewOnlyText,
  onToggleTakeover,
  callAction,
  composer,
  error,
  onDelete,
}) {
  const c = conversations.find((x) => x.contactId === selectedId);
  const [detailsOpen, setDetailsOpen] = useState(() => window.matchMedia('(min-width: 1380px)').matches);
  const [awayFromEnd, setAwayFromEnd] = useState(false);
  const scrollRef = useRef(null);
  const atEndRef = useRef(true);

  function scrollToEnd() {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }

  // Opening a chat always starts at its latest message. After that, only
  // follow new messages if the reader is already at the bottom - someone
  // reading older ones must not be yanked down by every poll.
  useEffect(() => {
    atEndRef.current = true;
    setAwayFromEnd(false);
  }, [selectedId]);
  useEffect(() => {
    if (atEndRef.current) scrollToEnd();
  }, [thread]);

  function handleScroll() {
    const el = scrollRef.current;
    if (!el) return;
    atEndRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
    setAwayFromEnd(!atEndRef.current);
  }

  const lastIn = [...thread].reverse().find((m) => m.direction === 'in');
  const windowClosed = c?.channel === 'whatsapp' && lastIn && Date.now() - lastIn.ts > REPLY_WINDOW_MS;

  return (
    <div className={`chat ${c ? 'has-chat' : ''} ${c && detailsOpen ? 'with-details' : ''}`}>
      <ChatList
        conversations={conversations}
        loaded={loaded}
        selectedId={selectedId}
        onSelect={onSelect}
        officeControl={officeControl}
        searchPlaceholder={searchPlaceholder}
        emptyText={emptyText}
      />

      <section className="chat-main" aria-label="Open chat">
        {!c && (
          <div className="chat-placeholder">
            <Icon name="chat" size={34} />
            <p>Pick a chat to read it. New messages appear on their own.</p>
          </div>
        )}
        {c && (
          <>
            <header className="chat-head">
              <button type="button" className="secondary icon-button chat-back" aria-label="Back to chats" onClick={() => onSelect(null)}><Icon name="arrowLeft" size={18} /></button>
              <button type="button" className="chat-person" onClick={() => setDetailsOpen((v) => !v)} title="Show or hide details">
                <Avatar c={c} size={38} />
                <span>
                  <strong>{contactLabel(c)}</strong>
                  <small>{c.channel === 'whatsapp' ? (c.name || c.username ? c.contactId : 'WhatsApp') : CHANNELS[c.channel]?.name}</small>
                </span>
              </button>
              <div className="chat-actions">
                {canReply && (
                  <div className="segmented who-replies" role="group" aria-label="Who replies in this chat">
                    <button type="button" aria-pressed={!c.humanTakeover} onClick={() => c.humanTakeover && onToggleTakeover()} title="The bot answers this candidate"><Icon name="bot" size={15} /> Bot</button>
                    <button type="button" aria-pressed={c.humanTakeover} onClick={() => !c.humanTakeover && onToggleTakeover()} title="You answer; the bot stays silent"><Icon name="user" size={15} /> HR</button>
                  </div>
                )}
                {callAction}
                <button type="button" className="secondary icon-button" aria-pressed={detailsOpen} aria-label="Candidate details" title="Candidate details" onClick={() => setDetailsOpen((v) => !v)}><Icon name="info" size={18} /></button>
              </div>
            </header>

            <div className="chat-thread-wrap">
              <div className="chat-thread" ref={scrollRef} onScroll={handleScroll} onLoadCapture={() => atEndRef.current && scrollToEnd()}>
                {!threadLoaded && <p className="chat-empty">Loading messages…</p>}
                {threadLoaded && thread.length === 0 && <p className="chat-empty">No messages in this chat yet.</p>}
                <Thread messages={thread} />
              </div>
              {awayFromEnd && (
                <button type="button" className="secondary jump-latest" onClick={() => { atEndRef.current = true; scrollToEnd(); }}>
                  <Icon name="arrowDown" size={15} /> Latest messages
                </button>
              )}
            </div>

            <footer className="chat-foot">
              {error && <p className="status-line error" role="alert">{error}</p>}
              {!canReply ? (
                <p className="foot-note">{viewOnlyText}</p>
              ) : c.humanTakeover ? (
                <>
                  {windowClosed && (
                    <p className="foot-warning">
                      This candidate's last message was {formatDayLabel(lastIn.ts) === 'Yesterday' ? 'yesterday' : `on ${formatDayLabel(lastIn.ts)}`}. WhatsApp only delivers replies within 24 hours of it, so this one will probably fail.
                    </p>
                  )}
                  <Composer contactId={c.contactId} {...composer} />
                </>
              ) : (
                <div className="bot-note">
                  <span><Icon name="bot" size={18} /> The bot is answering this chat.</span>
                  <button type="button" onClick={onToggleTakeover}>Take over and reply</button>
                </div>
              )}
            </footer>
          </>
        )}
      </section>

      {c && detailsOpen && <DetailsPanel c={c} thread={thread} onClose={() => setDetailsOpen(false)} onDelete={onDelete} />}
    </div>
  );
}

// Office picker shown above the list (HR accounts just see their office name).
export function OfficePicker({ value, onChange, choices, allLabel, fixedLabel }) {
  if (!choices) return <strong className="office-fixed">{fixedLabel}</strong>;
  return (
    <select aria-label="Office" className="office-picker" value={value} onChange={(e) => onChange(e.target.value)}>
      {allLabel && <option value="">{allLabel}</option>}
      {choices.map((o) => <option key={o} value={o}>{allLabel ? o : `${o} office`}</option>)}
    </select>
  );
}
