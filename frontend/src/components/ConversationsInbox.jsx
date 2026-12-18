import { useEffect, useRef, useState } from 'react';
import { apiFetch } from '../api.js';
import * as callClient from '../callClient.js';
import Icon from './Icon.jsx';
import ChatWorkspace, { OfficePicker, contactLabel } from './ChatWorkspace.jsx';

const POLL_MS = 1500; // "real time" here means frequent polling, not a websocket
const OFFICES = ['Faisalabad', 'Lahore', 'Islamabad'];

function officeQuery(office) {
  return `?office=${encodeURIComponent(office)}`;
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
  const [callPermission, setCallPermission] = useState(null); // { status, isPermanent, expiresAt }
  const [callingEnabled, setCallingEnabled] = useState(false);
  const [requestingPermission, setRequestingPermission] = useState(false);
  const [recording, setRecording] = useState(false);
  const mediaRecorderRef = useRef(null);
  const wantsAutoCallRef = useRef(null); // contactId to auto-call once its permission is granted
  const selectedConvRef = useRef(null);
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
      apiFetch(`/admin/conversations${officeQuery(office)}`)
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
    setThreadLoaded(false);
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
          setThreadLoaded(true);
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

  useEffect(() => {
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

  const selectedConv = conversations.find((c) => c.contactId === selected);
  selectedConvRef.current = selectedConv;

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

  const permission = callPermission?.status;
  const callAction = canReply && callingEnabled && selectedConv?.channel === 'whatsapp' && (
    <button
      type="button"
      className="secondary call-button"
      onClick={handleCallClick}
      disabled={requestingPermission || permission === 'pending'}
      aria-label="Call"
      title={
        permission === 'granted'
          ? 'Call now'
          : permission === 'pending'
            ? 'Waiting for the candidate to accept. The call starts by itself once they do.'
            : "WhatsApp needs the candidate's permission first. This asks them, then calls as soon as they accept."
      }
    >
      <Icon name="phone" size={16} />
      <span className="call-label">{permission === 'pending' ? 'Waiting for permission' : requestingPermission ? 'Asking…' : 'Call'}</span>
    </button>
  );

  return (
    <ChatWorkspace
      conversations={conversations}
      loaded={loaded}
      selectedId={selected}
      onSelect={setSelected}
      officeControl={<OfficePicker value={office} onChange={setOffice} choices={hasOfficeChoice ? officeChoices : null} fixedLabel={`${office} office`} />}
      searchPlaceholder="Search name or number"
      emptyText={`No chats in ${office} yet. They appear here when a candidate messages this office.`}
      thread={thread}
      threadLoaded={threadLoaded}
      canReply={canReply}
      viewOnlyText="This account can read chats, but can't reply, take over from the bot or call."
      onToggleTakeover={toggleTakeover}
      callAction={callAction}
      composer={{ draft, setDraft, onSend: sendReply, sending, onFile: sendFile, attaching, recording, onToggleRecording: toggleRecording }}
      error={error}
      onDelete={isAdmin ? deleteConversation : null}
    />
  );
}
