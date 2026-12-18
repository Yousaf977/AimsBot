import { useEffect, useRef, useState } from 'react';
import * as callClient from '../callClient.js';
import { showCallNotification } from '../notifications.js';

// Mounted once at the top of App.jsx (a sibling to the sidebar/content, not
// inside any tab) so an incoming-call banner is visible no matter which tab
// HR is on when a candidate calls. Owns the single active RTCPeerConnection
// for the whole dashboard - there's only ever one call at a time.
//
// Meta's Calling API exchanges one COMPLETE SDP blob per step (offer, then
// answer) rather than trickling ICE candidates over time, so every offer/
// answer here waits for ICE gathering to finish before it's sent - the
// standard non-trickle technique (setLocalDescription, then wait for
// icegatheringstatechange to reach 'complete'). Default ICE config is public
// STUN; this is the piece most likely to need a TURN server added once a
// real call is tested end-to-end.
const ICE_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }];

async function waitForIceGatheringComplete(pc) {
  if (pc.iceGatheringState === 'complete') return;
  await new Promise((resolve) => {
    function check() {
      if (pc.iceGatheringState === 'complete') {
        pc.removeEventListener('icegatheringstatechange', check);
        resolve();
      }
    }
    pc.addEventListener('icegatheringstatechange', check);
    // Safety timeout - don't let a stalled candidate gatherer hang a call
    // forever; send whatever we have after 3s.
    setTimeout(resolve, 3000);
  });
}

export default function CallManager({ session }) {
  const [incoming, setIncoming] = useState(null); // { waCallId, office, contactId, sdpOffer }
  const [activeCall, setActiveCallState] = useState(null); // { waCallId, contactId, office, direction, connectedAt }
  const [muted, setMuted] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState(null);
  // Mirrors activeCall synchronously - the WS subscription closure is created
  // once, so it must read the current call from here to match event ids.
  const activeCallRef = useRef(null);
  // Outbound call hung up before call_initiated gave us its waCallId.
  const pendingHangupRef = useRef(null);
  const pcRef = useRef(null);
  const audioRef = useRef(null);
  const localStreamRef = useRef(null);
  const callTimeoutRef = useRef(null);

  useEffect(() => {
    if (!session) return undefined;
    callClient.connect();
    return () => callClient.disconnect();
  }, [session]);

  useEffect(() => {
    if (!activeCall?.connectedAt) return undefined;
    const id = setInterval(() => setElapsed(Math.floor((Date.now() - activeCall.connectedAt) / 1000)), 1000);
    return () => clearInterval(id);
  }, [activeCall?.connectedAt]);

  function setActiveCall(next) {
    const value = typeof next === 'function' ? next(activeCallRef.current) : next;
    activeCallRef.current = value;
    setActiveCallState(value);
  }

  function teardown() {
    pcRef.current?.close();
    pcRef.current = null;
    localStreamRef.current?.getTracks().forEach((t) => t.stop());
    localStreamRef.current = null;
    clearTimeout(callTimeoutRef.current);
    callTimeoutRef.current = null;
    setActiveCall(null);
    setIncoming(null);
    setMuted(false);
    setElapsed(0);
  }

  function createPeerConnection() {
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    pc.ontrack = (evt) => {
      if (audioRef.current) audioRef.current.srcObject = evt.streams[0];
    };
    pcRef.current = pc;
    return pc;
  }

  async function startOutboundCall(contactId, office, contactName) {
    // One call at a time (the active-call bar is already showing).
    if (pcRef.current || activeCallRef.current) return;
    setError(null);
    try {
      const pc = createPeerConnection();
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      localStreamRef.current = stream;
      stream.getTracks().forEach((track) => pc.addTrack(track, stream));

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await waitForIceGatheringComplete(pc);

      // Check the send actually went out BEFORE showing "Calling…" - the
      // dashboard connection can be mid-reconnect (a brief network blip, tab
      // was backgrounded, etc.), and a silently-dropped send previously left
      // an optimistic "Calling…" banner up forever with no real call ever
      // reaching the server, no error, nothing in the calls table at all.
      const sent = callClient.send({ type: 'call_offer', contactId, office, sdp: pc.localDescription.sdp });
      if (!sent) {
        throw new Error('Not connected to the dashboard server right now - please wait a moment and try again.');
      }
      setActiveCall({ waCallId: null, contactId, office, direction: 'outbound', contactName, connectedAt: null });

      // The send succeeding only proves the request left the browser - if
      // the server or Meta's API never answers back at all (rather than
      // replying with a clear call_error), don't leave "Calling…" up forever.
      clearTimeout(callTimeoutRef.current);
      callTimeoutRef.current = setTimeout(() => {
        setError('No response for this call after 20 seconds - it may not have gone through.');
        teardown();
      }, 20000);
    } catch (err) {
      setError(err.message || 'Could not start the call.');
      teardown();
    }
  }

  useEffect(() => {
    callClient.registerCallStarter(startOutboundCall);
    return () => callClient.registerCallStarter(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    return callClient.subscribe(async (msg) => {
      if (msg.type === 'incoming_call') {
        setIncoming({ waCallId: msg.waCallId, office: msg.office, contactId: msg.contactId, sdpOffer: msg.sdpOffer });
        // requireInteraction keeps this on screen until dismissed rather
        // than auto-disappearing after a few seconds - a missed call is
        // costly enough that it shouldn't vanish unnoticed. Real Answer/
        // Decline buttons on the notification itself (see notifications.js/
        // sw.js) - clicking them posts back to the message listener below.
        const notifStatus = await showCallNotification('📞 Incoming call', `${msg.contactId} (${msg.office})`, {
          waCallId: msg.waCallId,
        });
        // Temporary diagnostic: reports exactly what happened on THIS
        // browser at the moment the ring arrived, back to the server logs -
        // since the whole point is to see this even when the tab is
        // minimized/backgrounded and nobody's watching DevTools live.
        callClient.send({
          type: 'client_debug',
          event: 'incoming_call_received',
          waCallId: msg.waCallId,
          notifStatus,
          notifPermission: typeof Notification !== 'undefined' ? Notification.permission : 'unsupported',
          visibilityState: document.visibilityState,
          hasFocus: document.hasFocus(),
        });
      } else if (msg.type === 'call_initiated') {
        // HR already hung up while this was in flight - end it on WhatsApp too.
        const pending = pendingHangupRef.current;
        if (pending && pending.contactId === msg.contactId) {
          pendingHangupRef.current = null;
          callClient.send({ type: 'hangup', waCallId: msg.waCallId, office: pending.office });
          return;
        }
        const cur = activeCallRef.current;
        if (!cur || cur.direction !== 'outbound' || cur.waCallId || cur.contactId !== msg.contactId) return;
        // The server confirmed Meta actually accepted the call request - the
        // "no response at all" timeout no longer applies once we know that.
        clearTimeout(callTimeoutRef.current);
        setActiveCall({ ...cur, waCallId: msg.waCallId });
      } else if (msg.type === 'call_answered') {
        // The candidate answered OUR outbound call - their SDP answer arrives
        // here. Broadcast office-wide, so only act on our own call id.
        const cur = activeCallRef.current;
        if (!cur?.waCallId || cur.waCallId !== msg.waCallId || cur.direction !== 'outbound') return;
        clearTimeout(callTimeoutRef.current);
        const pc = pcRef.current;
        if (pc && pc.signalingState === 'have-local-offer') {
          await pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
          setActiveCall((prev) => (prev && prev.waCallId === msg.waCallId ? { ...prev, connectedAt: Date.now() } : prev));
        }
      } else if (msg.type === 'call_ended') {
        setIncoming((prev) => (prev?.waCallId === msg.waCallId ? null : prev));
        // Broadcast office-wide - only tear down if it's OUR call that ended.
        if (activeCallRef.current?.waCallId && activeCallRef.current.waCallId === msg.waCallId) teardown();
      } else if (msg.type === 'call_permission_updated') {
        // ConversationsInbox subscribes to this itself for its own UI; no
        // action needed here.
      } else if (msg.type === 'call_error') {
        setError(msg.error);
        // Errors without a call id belong to a pending outbound offer.
        const cur = activeCallRef.current;
        if (!msg.waCallId || (cur?.waCallId && cur.waCallId === msg.waCallId)) teardown();
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function acceptIncoming() {
    if (!incoming) return;
    const ringing = incoming;
    setError(null);
    // Already on a call: end it properly first instead of leaking its pc/mic.
    if (pcRef.current || activeCallRef.current) hangup();
    try {
      const pc = createPeerConnection();
      await pc.setRemoteDescription({ type: 'offer', sdp: ringing.sdpOffer });

      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      localStreamRef.current = stream;
      stream.getTracks().forEach((track) => pc.addTrack(track, stream));

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await waitForIceGatheringComplete(pc);

      callClient.send({ type: 'call_accept', waCallId: ringing.waCallId, office: ringing.office, sdp: pc.localDescription.sdp });
      setActiveCall({
        waCallId: ringing.waCallId,
        contactId: ringing.contactId,
        office: ringing.office,
        direction: 'inbound',
        connectedAt: Date.now(),
      });
      setIncoming(null);
    } catch (err) {
      setError(err.message || 'Could not answer the call.');
      teardown();
    }
  }

  function rejectIncoming() {
    if (!incoming) return;
    callClient.send({ type: 'call_reject', waCallId: incoming.waCallId, office: incoming.office });
    setIncoming(null);
  }

  // Relays a click on the notification's own Answer/Decline buttons (see
  // sw.js's notificationclick handler, which posts here) into the exact
  // same accept/reject logic the in-app banner's buttons already use -
  // depends on [incoming] so this always closes over the CURRENT ringing
  // call, not whatever was ringing (or nothing) the first time this
  // component rendered.
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return undefined;
    function handleMessage(event) {
      if (event.data?.type !== 'call_notification_action') return;
      if (event.data.action === 'answer') acceptIncoming();
      else if (event.data.action === 'decline') rejectIncoming();
      // 'focus' (clicking the notification body, not a button) needs no
      // action here - the browser already focused the window itself.
    }
    navigator.serviceWorker.addEventListener('message', handleMessage);
    return () => navigator.serviceWorker.removeEventListener('message', handleMessage);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [incoming]);

  function hangup() {
    const cur = activeCallRef.current;
    if (cur?.waCallId) {
      callClient.send({ type: 'hangup', waCallId: cur.waCallId, office: cur.office });
    } else if (cur?.direction === 'outbound') {
      // No waCallId yet - hang up as soon as call_initiated delivers it.
      const pending = { contactId: cur.contactId, office: cur.office };
      pendingHangupRef.current = pending;
      setTimeout(() => {
        if (pendingHangupRef.current === pending) pendingHangupRef.current = null;
      }, 30000);
    }
    teardown();
  }

  function toggleMute() {
    const track = localStreamRef.current?.getAudioTracks()?.[0];
    if (!track) return;
    track.enabled = muted; // if currently muted, enabling now
    setMuted(!muted);
  }

  function formatElapsed(sec) {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  return (
    <>
      <audio ref={audioRef} autoPlay />

      {incoming && (
        <div
          style={{
            position: 'fixed',
            top: 0,
            left: 0,
            right: 0,
            zIndex: 1000,
            background: 'var(--danger-solid)',
            color: '#fff',
            padding: '12px 20px',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
          }}
        >
          <span>📞 Incoming call — {incoming.contactId} ({incoming.office})</span>
          <div style={{ display: 'flex', gap: 8 }}>
            <button onClick={acceptIncoming} style={{ background: 'var(--success-solid)' }}>Accept</button>
            <button onClick={rejectIncoming} style={{ background: '#fff', color: 'var(--danger)' }}>Reject</button>
          </div>
        </div>
      )}

      {activeCall && (
        <div
          style={{
            position: 'fixed',
            bottom: 0,
            left: 0,
            right: 0,
            zIndex: 1000,
            background: 'var(--success-solid)',
            color: '#fff',
            padding: '10px 20px',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
          }}
        >
          <span>
            📞 {activeCall.connectedAt ? `On call with ${activeCall.contactId} — ${formatElapsed(elapsed)}` : `Calling ${activeCall.contactId}…`}
          </span>
          <div style={{ display: 'flex', gap: 8 }}>
            <button onClick={toggleMute} style={{ background: '#fff', color: 'var(--success)' }}>
              {muted ? 'Unmute' : 'Mute'}
            </button>
            <button onClick={hangup} style={{ background: 'var(--danger-solid)' }}>Hang Up</button>
          </div>
        </div>
      )}

      {error && !incoming && !activeCall && (
        <div
          style={{
            position: 'fixed',
            bottom: 0,
            left: 0,
            right: 0,
            zIndex: 1000,
            background: 'var(--danger-soft)',
            color: 'var(--danger)',
            padding: '10px 20px',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
          }}
        >
          <span>Call error: {error}</span>
          <button onClick={() => setError(null)} style={{ background: 'transparent', color: 'var(--danger)' }}>✕</button>
        </div>
      )}
    </>
  );
}
