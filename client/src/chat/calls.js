// ─────────────────────────────────────────────────────────────
// src/chat/calls.js  —  Sellspark Connect calls (WebRTC): 1-to-1 that can grow into a group call
// ─────────────────────────────────────────────────────────────
// One call at a time, kept here (not in a page) so it carries on while
// you move around HRMS. The server only rings and passes connection
// details (server: services/chatCalls.js); sound and video go browser
// to browser — one connection per person in the call (a small mesh).
//   startCall(conv, video)  ring the other person of a 1-to-1 chat
//   accept(withVideo) · decline() · hangUp()
//   addPeople(ids)          ring more people into this call — nothing drops;
//                           when they answer they connect to everyone (like WhatsApp)
//   toggleMic() · toggleCamera() · toggleScreen() · setMinimized(bool)
//   sendCallData(to, x) / onCallData(fn)   small messages to one person of the call
//                           (take control: asks + mouse / keys), through the server's relay
//   myScreen()              what I share now ({ displaySurface, width, height }) or null
//   useCall()               the current call for the screen (CallLayer):
//                           members [{ id, name, state, media, stream, connected }],
//                           group (more than one other person); for a 1-to-1 call
//                           also remoteStream / peerMedia of the other person
// Every connection always opens an audio and a video channel, so the camera or
// screen sharing can be switched on at any time without starting over.
// ─────────────────────────────────────────────────────────────

import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { chatEmit, onChat } from './chatSocket';
import { onNativeHangUp, setOngoing } from '../native/ongoing';
import { blurPref, createBlurredTrack, onBlurPref, setBlurPref } from '../media/backgroundBlur';

const IDLE = { phase: 'idle' };
let state = IDLE;
const subs = new Set();
function set(patch) { state = patch === IDLE ? IDLE : { ...state, ...patch }; subs.forEach((fn) => fn(state)); }
export function useCall() {
  const [s, setS] = useState(state);
  useEffect(() => { subs.add(setS); setS(state); return () => subs.delete(setS); }, []);
  return s;
}
export const callState = () => state;

let local = null;        // MediaStream (mic + camera)
let cameraTrack = null;   // the camera itself (raw)
let blurFx = null;        // background blur on: { track, input, stop } — `local` then holds blurFx.track
let screenTrack = null;
let ringer = null;
// the people in the call (not me): id → { id, name, state: ringing | joined }
const roster = new Map();
// one connection per person: id → { pc, remote: MediaStream, pending: [], timer, connected, offerer }
const peers = new Map();
const tries = new Map();  // id → connection attempts so far (the newcomer retries twice)
const failed = new Set(); // people we couldn't connect to (shown as such)
let history = [];         // everyone rung into the call with their times (the server's view) — the People panel
const setHistory = (h) => { if (Array.isArray(h)) history = h.map((x) => ({ id: x.id, name: x.name, status: x.state, host: !!x.host, invitedByName: x.invitedBy, invitedById: x.invitedById, invites: x.invites || [], invitedAt: x.invitedAt, endedAt: x.endedAt, segments: x.segments || [] })); };
const media = new Map();  // id → { mic, camera, screen }

// ── ringtone (no audio files) ──
function ring(kind) {
  stopRing();
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    let alive = true;
    const beep = (at, f, len) => {
      const o = ctx.createOscillator(); const g = ctx.createGain();
      o.frequency.value = f; o.type = 'sine';
      g.gain.setValueAtTime(0, at); g.gain.linearRampToValueAtTime(kind === 'in' ? 0.18 : 0.06, at + 0.02); g.gain.setValueAtTime(kind === 'in' ? 0.18 : 0.06, at + len - 0.05); g.gain.linearRampToValueAtTime(0, at + len);
      o.connect(g); g.connect(ctx.destination); o.start(at); o.stop(at + len);
    };
    const loop = () => {
      if (!alive) return;
      const t = ctx.currentTime;
      if (kind === 'in') { beep(t, 880, 0.35); beep(t + 0.45, 660, 0.35); beep(t + 0.9, 880, 0.35); } else { beep(t, 440, 1.2); }
      setTimeout(loop, kind === 'in' ? 2200 : 3500);
    };
    loop();
    ringer = () => { alive = false; ctx.close().catch(() => {}); };
  } catch { ringer = null; }
}
function stopRing() { if (ringer) ringer(); ringer = null; }
// the same ringtone when someone pulls you into a meeting (ChatBridge)
export const ringtone = { start: () => ring('in'), stop: () => stopRing() };

// what the screen shows: everyone in the call with their sound / picture
function publish(extra = {}) {
  const members = [...roster.values()].map((r) => {
    const p = peers.get(r.id);
    return { id: r.id, name: r.name, state: r.state, media: media.get(r.id) || { mic: true, camera: false, screen: false }, stream: p?.remote || null, connected: !!p?.connected, failed: failed.has(r.id) && !p?.connected };
  });
  const group = members.length > 1;
  const one = !group ? members[0] : null;
  set({
    members, group, history, tick: Date.now(),
    ...(one ? { remoteStream: one.stream, peerMedia: one.media } : { remoteStream: null }),
    ...extra,
  });
}

function closePeer(id) {
  const p = peers.get(id);
  if (!p) return;
  clearTimeout(p.timer);
  try { p.pc.close(); } catch { /* closed */ }
  p.remote.getTracks().forEach((t) => t.stop());
  peers.delete(id);
}

function cleanup() {
  stopRing();
  [...peers.keys()].forEach(closePeer);
  roster.clear(); media.clear(); tries.clear(); failed.clear(); history = [];
  local?.getTracks().forEach((t) => t.stop());
  screenTrack?.stop(); cameraTrack?.stop(); blurFx?.stop(); blurFx = null;
  local = null; cameraTrack = null; screenTrack = null;
}

// told when a call ends (call notes post themselves to the chat then)
const endHooks = new Set();
export function onCallEnd(fn) { endHooks.add(fn); return () => endHooks.delete(fn); }

function end(message, kind = 'info') {
  const was = state;
  cleanup();
  set(IDLE);
  endHooks.forEach((fn) => { try { fn(was); } catch { /* a hook never breaks hanging up */ } });
  if (message) (kind === 'error' ? toast.error : toast)(message, { icon: kind === 'error' ? undefined : '📞' });
  return was;
}

// The camera picked in a call (kept on this browser); calls start with it when it's still there
const CAM_KEY = 'allatone.call.camera';
const savedCam = () => { try { return localStorage.getItem(CAM_KEY) || ''; } catch { return ''; } };
const MIC_KEY = 'allatone.call.mic';
const savedMic = () => { try { return localStorage.getItem(MIC_KEY) || ''; } catch { return ''; } };
const micAudio = (id = savedMic(), exact = false) => ({ echoCancellation: true, noiseSuppression: true, ...(id ? { deviceId: exact ? { exact: id } : { ideal: id } } : {}) });
const camVideo = (id = savedCam()) => ({ width: { ideal: 1280 }, height: { ideal: 720 }, ...(id ? { deviceId: { ideal: id } } : {}) });

async function getMedia(video) {
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: micAudio(), video: video ? camVideo() : false });
    return s;
  } catch (e) {
    if (video) {   // no camera / not allowed → try sound only
      try { const s = await navigator.mediaDevices.getUserMedia({ audio: true }); toast('Camera not available — continuing with sound only'); return s; } catch { /* fall through */ }
    }
    throw new Error(e?.name === 'NotAllowedError' ? 'Allow the microphone (and camera) to make calls' : 'No microphone found');
  }
}

// the video that goes out: the camera, or the camera with the background blurred
const outVideo = () => (blurFx && blurFx.input === cameraTrack ? blurFx.track : cameraTrack);
// what every connection sends as video right now: the shared screen, else the camera
const sendingVideo = () => screenTrack || outVideo() || null;
const videoSenderOf = (pc) => pc?.getTransceivers().find((t) => t.receiver.track?.kind === 'video')?.sender || null;
const allVideoSenders = () => [...peers.values()].map((p) => videoSenderOf(p.pc)).filter(Boolean);

// Keep `local` and the senders on the right video after the camera or the blur changes
let blurBusy = Promise.resolve();
function syncVideo() {
  blurBusy = blurBusy.then(async () => {
    if (!local) return;
    const want = blurPref() && !!cameraTrack;
    const prev = blurFx;
    if (!want || (prev && prev.input !== cameraTrack)) blurFx = null;
    if (want && !blurFx) {
      const cam = cameraTrack;
      try { blurFx = await createBlurredTrack(cam); } catch { blurFx = null; setBlurPref(false); toast.error('Background blur isn’t available on this device'); }
      if (blurFx && (!local || cameraTrack !== cam)) { blurFx.stop(); blurFx = null; if (!local) return; }   // the call ended / camera changed meanwhile
    }
    const out = outVideo();
    local.getVideoTracks().forEach((t) => { if (t !== out) local.removeTrack(t); });
    if (out && !local.getVideoTracks().includes(out)) local.addTrack(out);
    if (!screenTrack) await Promise.all(allVideoSenders().map((s) => s.replaceTrack(out || null).catch(() => {})));
    if (prev && prev !== blurFx) prev.stop();
    set({ blur: !!blurFx, localStream: local, tick: Date.now() });
  }).catch(() => {});
  return blurBusy;
}
// Background effects changed (none ↔ an effect) → the camera track follows; blur ↔ colour ↔ picture needs nothing
if (typeof window !== 'undefined') onBlurPref(() => { if (local) syncVideo(); });
export async function toggleBlur() {
  setBlurPref(!blurPref());
  await syncVideo();
}

function sendMedia() {
  if (!state.callId) return;
  const mic = !!local?.getAudioTracks()[0]?.enabled;
  chatEmit('call:media', { callId: state.callId, mic, camera: !!cameraTrack && !screenTrack, screen: !!screenTrack });
}

// the call is "active" once the first connection is up
function markActive() {
  if (state.phase !== 'active') set({ phase: 'active', startedAt: state.joinedAt || Date.now(), reconnecting: false });
}

// A connection to one person. The newcomer makes the offer (offerer = true).
function newPeer(id, offerer) {
  closePeer(id);
  const pc = new RTCPeerConnection({ iceServers: state.iceServers || [] });
  const p = { pc, remote: new MediaStream(), pending: [], connected: false, timer: null, offerer };
  peers.set(id, p);
  pc.ontrack = (e) => { if (!p.remote.getTracks().includes(e.track)) p.remote.addTrack(e.track); publish(); };
  pc.onicecandidate = (e) => { if (e.candidate && state.callId) chatEmit('call:signal', { callId: state.callId, to: id, data: { candidate: e.candidate } }); };
  pc.onconnectionstatechange = () => {
    if (peers.get(id) !== p) return;
    const st = pc.connectionState;
    if (st === 'connected') { clearTimeout(p.timer); p.connected = true; failed.delete(id); tries.delete(id); markActive(); set({ reconnecting: false }); publish(); sendMedia(); }
    if (st === 'disconnected') { p.connected = false; publish(); if (peers.size === 1) set({ reconnecting: true }); }
    if (st === 'failed') failPeer(id);
  };
  // not connected in 25 s → give up on this person (the network needs a TURN relay)
  p.timer = setTimeout(() => { if (peers.get(id) === p && !p.connected) failPeer(id); }, 25000);
  if (offerer) {
    pc.addTransceiver(local.getAudioTracks()[0], { direction: 'sendrecv', streams: [local] });
    const v = sendingVideo();
    if (v) pc.addTransceiver(v, { direction: 'sendrecv', streams: [local] }); else pc.addTransceiver('video', { direction: 'sendrecv' });
    (async () => {
      try {
        if (screenTrack) await sharpSender(videoSenderOf(pc), true);
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        chatEmit('call:signal', { callId: state.callId, to: id, data: { sdp: pc.localDescription } });
      } catch (e) { console.warn('call offer', e); }
    })();
  }
  return p;
}

// one person couldn't be reached: a 1-to-1 call ends; in a group call the newcomer
// tries again (twice), then that person shows "Couldn't connect" — the rest carry on
function failPeer(id) {
  const name = roster.get(id)?.name?.split(' ')[0] || 'someone';
  const others = [...roster.values()].filter((r) => r.id !== id && r.state === 'joined');
  const p = peers.get(id);
  if (!others.length && [...peers.values()].every((x) => !x.connected)) {
    chatEmit('call:end', { callId: state.callId, failed: true });
    end(state.phase === 'active' ? 'The call dropped — the network blocked the connection' : 'Couldn’t connect the call — the network may be blocking it', 'error');
    return;
  }
  const wasOfferer = !!p?.offerer;
  closePeer(id);
  const n = (tries.get(id) || 0) + 1;
  tries.set(id, n);
  if (wasOfferer && n <= 2 && roster.get(id)?.state === 'joined') {
    setTimeout(() => { if (state.callId && roster.get(id)?.state === 'joined' && !peers.get(id)?.connected) newPeer(id, true); }, 1500);
    publish();
    return;
  }
  failed.add(id);
  publish();
  toast.error(`Couldn’t connect to ${name} — their network or app may be blocking it. They can leave and be added again.`, { duration: 8000 });
}

async function addCandidate(p, c) {
  try { await p.pc.addIceCandidate(c); } catch { /* old / bad candidate */ }
}

// ═══════════════════════════════════════════════════════════
// CALLER
// ═══════════════════════════════════════════════════════════
export async function startCall(conv, video) {
  if (state.phase !== 'idle') { toast('You are already on a call'); return; }
  if (!window.RTCPeerConnection || !navigator.mediaDevices?.getUserMedia) { toast.error('Calls need a newer browser'); return; }
  const peer = conv.other || { id: null, name: conv.name };
  set({ phase: 'outgoing', video, peer, conversationId: conv.id, mic: true, minimized: false, peerMedia: { mic: true, camera: false, screen: false }, members: [], group: false });
  try {
    local = await getMedia(video);
    cameraTrack = local.getVideoTracks()[0] || null;
    set({ localStream: local, camera: !!cameraTrack });
    syncVideo();   // blur (if on) joins when ready — the call doesn't wait for it
  } catch (e) { end(e.message, 'error'); return; }
  if (state.phase !== 'outgoing') { cleanup(); return; }
  chatEmit('call:start', { conversationId: conv.id, video }, (r) => {
    if (!r || r.error) {
      const why = r?.error === 'offline' ? `${peer.name} isn’t online — they’ll see a missed call` : r?.error === 'busy' ? `${peer.name} is on another call` : r?.error || 'Could not call';
      end(why, r?.error === 'offline' || r?.error === 'busy' ? 'info' : 'error');
      return;
    }
    if (state.phase !== 'outgoing') { chatEmit('call:cancel', { callId: r.callId }); return; }   // hung up before the server answered
    if (peer.id) roster.set(peer.id, { id: peer.id, name: peer.name, state: 'ringing' });
    setHistory(r.history);
    set({ callId: r.callId, iceServers: r.iceServers, max: r.max || 6 });
    publish();
    ring('out');
  });
}

// ═══════════════════════════════════════════════════════════
// CALLEE (also: someone adding me to their call)
// ═══════════════════════════════════════════════════════════
function onIncoming(c) {
  if (state.phase !== 'idle') return;   // the server says busy anyway
  set({ phase: 'incoming', callId: c.callId, conversationId: c.conversationId || null, video: c.video, peer: c.from, minimized: false, peerMedia: { mic: true, camera: c.video, screen: false }, invite: c.group ? { with: c.with || [] } : null, members: [], group: false });
  // Answered on the phone's ringing screen (Sellspark for Android opens …?answer=<call id>) → pick it up now
  try {
    const u = new URL(window.location.href);
    if (u.searchParams.get('answer') === c.callId) {
      u.searchParams.delete('answer'); window.history.replaceState(window.history.state, '', u.pathname + (u.search || '') + u.hash);
      setTimeout(() => accept(!!c.video), 0);
      return;
    }
  } catch { /* */ }
  ring('in');
  if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
    const title = c.group ? `${c.from.name} is adding you to a call` : `${c.from.name} is calling`;
    try { const n = new Notification(title, { body: c.group ? `With ${(c.with || []).map((w) => w.name).join(', ')}` : c.video ? 'Video call' : 'Voice call', icon: '/icons/chat-192.png', tag: `call-${c.callId}`, requireInteraction: true }); n.onclick = () => { window.focus(); n.close(); }; } catch { /* not allowed */ }
  }
}

export async function accept(withVideo) {
  if (state.phase !== 'incoming') return;
  stopRing();
  set({ phase: 'connecting' });
  try {
    local = await getMedia(withVideo);
    cameraTrack = local.getVideoTracks()[0] || null;
    set({ localStream: local, camera: !!cameraTrack, mic: true });
    syncVideo();   // blur (if on) joins when ready — the call doesn't wait for it
  } catch (e) { chatEmit('call:decline', { callId: state.callId }); end(e.message, 'error'); return; }
  if (state.phase !== 'connecting') { cleanup(); return; }   // it ended while the browser asked for the mic
  chatEmit('call:accept', { callId: state.callId }, (r) => {
    if (!r || r.error) { end(r?.error || 'This call has ended'); return; }
    // the clock shows the call's time, not mine
    setHistory(r.history);
    set({ iceServers: r.iceServers, max: r.max || 6, joinedAt: Date.now() - (r.elapsedMs || 0), invite: null });
    for (const m of r.members || []) { roster.set(m.id, { id: m.id, name: m.name, state: 'joined' }); newPeer(m.id, true); }
    publish();
  });
}

export function decline() {
  if (state.phase !== 'incoming') return;
  chatEmit('call:decline', { callId: state.callId });
  end();
}

// take control & co: { x } rides the same relay as the connection details
const dataSubs = new Set();
export function onCallData(fn) { dataSubs.add(fn); return () => dataSubs.delete(fn); }
export function sendCallData(to, x) { if (state.callId && to) chatEmit('call:signal', { callId: state.callId, to, data: { x } }); }
export const myScreen = () => (screenTrack && screenTrack.readyState !== 'ended' ? (screenTrack.getSettings?.() || {}) : null);

async function onSignal({ callId, from, data }) {
  if (callId === state.callId && data?.x && from) { dataSubs.forEach((fn) => { try { fn(from, data.x); } catch { /* one listener never breaks the call */ } }); return; }
  if (callId !== state.callId || !local) return;
  const id = from || [...roster.keys()][0];
  if (!id) return;
  let p = peers.get(id);
  try {
    if (data.sdp?.type === 'offer') {
      if (!p || p.pc.signalingState !== 'stable' || p.pc.remoteDescription) p = newPeer(id, false);   // a newcomer (or a fresh start) offers
      const { pc } = p;
      await pc.setRemoteDescription(data.sdp);
      for (const t of pc.getTransceivers()) {
        t.direction = 'sendrecv';
        const kind = t.receiver.track?.kind;
        if (kind === 'audio') await t.sender.replaceTrack(local.getAudioTracks()[0] || null);
        if (kind === 'video') { await t.sender.replaceTrack(sendingVideo()); if (screenTrack) await sharpSender(t.sender, true); }
        if (kind) t.sender.setStreams?.(local);
      }
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      chatEmit('call:signal', { callId, to: id, data: { sdp: pc.localDescription } });
      for (const c of p.pending) await addCandidate(p, c); p.pending = [];
      if (!roster.has(id)) roster.set(id, { id, name: 'Someone', state: 'joined' });
      publish();
    } else if (data.sdp?.type === 'answer') {
      if (!p) return;
      await p.pc.setRemoteDescription(data.sdp);
      for (const c of p.pending) await addCandidate(p, c); p.pending = [];
    } else if (data.candidate) {
      if (!p) return;
      if (p.pc.remoteDescription) await addCandidate(p, data.candidate); else p.pending.push(data.candidate);
    }
  } catch (e) { console.warn('call signal', e); }
}

// ═══════════════════════════════════════════════════════════
// DURING THE CALL
// ═══════════════════════════════════════════════════════════
export function hangUp() {
  if (state.phase === 'idle') return;
  if (state.callId) chatEmit(state.phase === 'outgoing' ? 'call:cancel' : 'call:end', { callId: state.callId });
  const was = end();
  if (was.startedAt) toast(`Call ended · ${duration(was.startedAt)}`, { icon: '📞' });
}

// Ring more people into this call — it keeps going; they connect to everyone when they answer
export function addPeople(ids) {
  return new Promise((resolve) => {
    if (!state.callId || state.phase !== 'active') { toast('Add people once the call has started'); resolve(false); return; }
    chatEmit('call:add', { callId: state.callId, userIds: ids }, (r) => {
      if (!r || r.error) { toast.error(r?.error || 'Couldn’t add people'); resolve(false); return; }
      for (const a of r.added || []) roster.set(a.id, { id: a.id, name: a.name, state: 'ringing' });
      publish();
      if (r.added?.length) toast(`Ringing ${r.added.map((a) => a.name.split(' ')[0]).join(', ')}…`, { icon: '📞' });
      for (const s of r.skipped || []) toast(`${s.name}: ${s.why}`, { icon: 'ℹ️' });
      resolve(true);
    });
  });
}

export function toggleMic() {
  const t = local?.getAudioTracks()[0];
  if (!t) return;
  t.enabled = !t.enabled;
  set({ mic: t.enabled });
  sendMedia();
}

export async function toggleCamera() {
  if (!local) return;
  if (cameraTrack) {
    cameraTrack.stop(); cameraTrack = null;
  } else {
    try {
      const s = await navigator.mediaDevices.getUserMedia({ video: camVideo() });
      cameraTrack = s.getVideoTracks()[0];
    } catch { toast.error('Allow the camera to turn it on'); return; }
  }
  await syncVideo();
  set({ camera: !!cameraTrack, localStream: local, tick: Date.now() });
  sendMedia();
}

// Microphones on this device (names show once the microphone has been allowed)
export async function listMics() {
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    return all.filter((d) => d.kind === 'audioinput' && d.deviceId !== 'communications').map((d, i) => ({ id: d.deviceId, label: d.label || `Microphone ${i + 1}` }));
  } catch { return []; }
}
export const currentMic = () => local?.getAudioTracks()[0]?.getSettings?.().deviceId || savedMic();

// Switch the microphone during a call: everyone hears the new one at once; muted stays muted
export async function switchMic(id) {
  try { localStorage.setItem(MIC_KEY, id); } catch { /* private mode */ }
  if (!local) return;
  const old = local.getAudioTracks()[0];
  if (old?.getSettings?.().deviceId === id) return;
  let s;
  try { s = await navigator.mediaDevices.getUserMedia({ audio: micAudio(id, true) }); } catch { toast.error('Couldn’t switch to that microphone'); return; }
  const t = s.getAudioTracks()[0];
  if (old) { t.enabled = old.enabled; local.removeTrack(old); }
  local.addTrack(t);
  await Promise.all([...peers.values()].flatMap((p) => p.pc.getSenders().filter((x) => x.track?.kind === 'audio' || (!x.track && p.pc.getTransceivers().some((tr) => tr.sender === x && tr.receiver.track?.kind === 'audio')))
    .map((x) => x.replaceTrack(t).catch(() => {}))));
  old?.stop();
  set({ localStream: local, tick: Date.now() });
}

// The chat with everyone in this call (call:chat); resolves to the conversation id
export const callChat = () => new Promise((resolve, reject) => {
  if (!state.callId) { reject(new Error('This call has ended')); return; }
  chatEmit('call:chat', { callId: state.callId }, (r) => (r?.conversationId ? resolve(r.conversationId) : reject(new Error(r?.error || 'Could not open the chat'))));
});

// Cameras on this device (names show once the camera has been allowed)
export async function listCameras() {
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    return all.filter((d) => d.kind === 'videoinput').map((d, i) => ({ id: d.deviceId, label: d.label || `Camera ${i + 1}` }));
  } catch { return []; }
}
export const currentCamera = () => cameraTrack?.getSettings?.().deviceId || savedCam();

// Switch the camera during a call: everyone gets the new picture at once
export async function switchCamera(id) {
  try { localStorage.setItem(CAM_KEY, id); } catch { /* private mode */ }
  if (!local) return;
  if (!cameraTrack) { await toggleCamera(); return; }   // camera off → turn it on with this one
  const old = cameraTrack;
  if (old.getSettings?.().deviceId === id) return;
  const want = { ...camVideo(id), deviceId: { exact: id } };
  let s;
  try { s = await navigator.mediaDevices.getUserMedia({ video: want }); } catch {
    // some cameras can't run next to another one: free the old one and try again
    old.stop();
    try { s = await navigator.mediaDevices.getUserMedia({ video: want }); } catch {
      try { s = await navigator.mediaDevices.getUserMedia({ video: camVideo(old.getSettings?.().deviceId) }); } catch { s = null; }
      toast.error('Couldn’t switch to that camera');
      if (!s) { cameraTrack = null; await syncVideo(); set({ camera: false, localStream: local, tick: Date.now() }); sendMedia(); return; }
    }
  }
  const t = s.getVideoTracks()[0];
  cameraTrack = t;
  await syncVideo();
  if (old.readyState !== 'ended') old.stop();
  set({ camera: true, localStream: local, tick: Date.now() });
  sendMedia();
}

// While a screen is shared the video sender keeps full resolution (frames drop
// instead when the network is tight) with room for up to 4 Mbps; the camera
// afterwards goes back to the browser's balanced default.
async function sharpSender(sender, on) {
  if (!sender?.getParameters || !sender.setParameters) return;
  try {
    const p = sender.getParameters();
    if (!p.encodings?.length) p.encodings = [{}];
    if (on) { p.degradationPreference = 'maintain-resolution'; p.encodings[0].maxBitrate = 4_000_000; p.encodings[0].maxFramerate = 15; p.encodings[0].scaleResolutionDownBy = 1; }
    else { p.degradationPreference = 'balanced'; delete p.encodings[0].maxBitrate; delete p.encodings[0].maxFramerate; delete p.encodings[0].scaleResolutionDownBy; }
    await sender.setParameters(p);
  } catch { /* not supported — the browser's defaults stay */ }
}

export async function toggleScreen() {
  if (screenTrack) {
    screenTrack.stop(); screenTrack = null;
    await Promise.all(allVideoSenders().map(async (s) => { await s.replaceTrack(outVideo()).catch(() => {}); await sharpSender(s, false); }));
    set({ screen: false, screenStream: null, surface: null });
    sendMedia();
    return;
  }
  if (!navigator.mediaDevices?.getDisplayMedia) { toast.error('Screen sharing isn’t available here'); return; }
  try {
    const s = await navigator.mediaDevices.getDisplayMedia({ video: { width: { ideal: 2560 }, height: { ideal: 1440 }, frameRate: { ideal: 15, max: 30 } }, audio: false, selfBrowserSurface: 'exclude', surfaceSwitching: 'include' });
    screenTrack = s.getVideoTracks()[0];
    try { screenTrack.contentHint = 'detail'; } catch { /* older browser */ }   // keep text sharp rather than motion smooth
    screenTrack.onended = () => { if (screenTrack) toggleScreen(); };   // "Stop sharing" in the browser bar
    await Promise.all(allVideoSenders().map(async (snd) => { await snd.replaceTrack(screenTrack).catch(() => {}); await sharpSender(snd, true); }));
    // what you share, shown back to you in a green frame
    set({ screen: true, screenStream: new MediaStream([screenTrack]), surface: screenTrack.getSettings?.().displaySurface || null });
    sendMedia();
  } catch { /* cancelled */ }
}

export const setMinimized = (v) => set({ minimized: !!v });
export function duration(from) {
  const s = Math.max(0, Math.round((Date.now() - from) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

// ═══════════════════════════════════════════════════════════
// SERVER EVENTS (subscribed once)
// ═══════════════════════════════════════════════════════════
const REASON = {
  declined: (n) => `${n} declined the call`,
  no_answer: (n) => `${n} didn’t answer`,
  cancelled: () => null,
  missed: () => null,
  answered_elsewhere: () => 'Answered on another device',
  hung_up: () => null,
  disconnected: (n) => `${n} left the call`,
  failed: () => 'The call couldn’t connect',
};
const first = (u) => u?.name?.split(' ')[0] || 'Someone';
let wired = false;
export function wireCalls() {
  if (wired) return;
  wired = true;
  onChat('call:incoming', onIncoming);
  // someone answered (1-to-1: stop my ringtone; their offer is on the way)
  onChat('call:accepted', ({ callId }) => { if (callId !== state.callId) return; stopRing(); if (state.phase === 'outgoing') set({ phase: 'connecting' }); });
  onChat('call:joined', ({ callId, user }) => {
    if (callId !== state.callId) return;
    const wasGroup = roster.size > 1;
    roster.set(user.id, { id: user.id, name: user.name, state: 'joined' });
    publish();
    if (wasGroup || roster.size > 1) toast(`${first(user)} joined the call`, { icon: '👋' });
  });
  onChat('call:declined', ({ callId, user }) => {
    if (callId !== state.callId) return;
    roster.delete(user.id); closePeer(user.id); publish();
    toast(`${first(user)} declined`, { icon: '📞' });
  });
  onChat('call:left', ({ callId, user }) => {
    if (callId !== state.callId) return;
    roster.delete(user.id); closePeer(user.id); media.delete(user.id); publish();
    toast(`${first(user)} left the call`, { icon: '👋' });
  });
  // who is in / still ringing (missed / declined ones drop off) — the server lists me too
  onChat('call:members', ({ callId, members, history: h }) => {
    if (callId !== state.callId) return;
    setHistory(h);
    const list = (members || []).filter((m) => m.id !== myId);
    const ids = new Set(list.map((m) => m.id));
    for (const id of [...roster.keys()]) if (!ids.has(id)) { roster.delete(id); closePeer(id); media.delete(id); }
    for (const m of list) roster.set(m.id, { id: m.id, name: m.name, state: m.state });
    publish();
  });
  onChat('call:signal', onSignal);
  onChat('call:media', (m) => {
    if (m.callId !== state.callId) return;
    const id = m.from || [...roster.keys()][0];
    media.set(id, { mic: m.mic, camera: m.camera, screen: m.screen });
    publish();
  });
  onChat('call:ended', ({ callId, reason }) => {
    if (callId !== state.callId) return;
    const name = first(state.peer);
    const startedAt = state.startedAt;
    end();
    const msg = REASON[reason]?.(name);
    if (startedAt && ['hung_up', 'disconnected'].includes(reason)) toast(`Call ended · ${duration(startedAt)}`, { icon: '📞' });
    else if (msg) toast(msg, { icon: '📞' });
  });
  // the live connection to the server dropped (the phone app in the background, a
  // network blip): a call in progress keeps going — the sound is person-to-person —
  // and is picked up again on the new connection (call:resume); the server waits
  // 30 s for that. A call still ringing ends.
  let lost = null;
  onChat('connected', (ok) => {
    if (state.phase === 'idle') return;
    if (!ok) {
      if (!['active', 'connecting'].includes(state.phase)) { end('Connection lost — the call ended', 'error'); return; }
      set({ reconnecting: true });
      clearTimeout(lost);
      lost = setTimeout(() => { if (state.phase !== 'idle') end('Connection lost — the call ended', 'error'); }, 32000);
      return;
    }
    clearTimeout(lost);
    const id = state.callId;
    chatEmit('call:resume', { callId: id }, (r) => {
      if (state.callId !== id) return;
      if (r?.ok) { if ([...peers.values()].some((p) => p.connected)) set({ reconnecting: false }); }
      else end('The call ended while you were offline', 'error');
    });
  });
  onChat('chat:closed', () => { clearTimeout(lost); if (state.phase !== 'idle') end(); });   // signed out
  // Sellspark for Android: "call in progress" notification while connecting / in the call
  // also while I'm calling and it rings (outgoing): "Calling <name>…" — keeps the app alive in the
  // background and its Hang up cancels the call
  subs.add((s) => setOngoing('call', ['outgoing', 'connecting', 'active'].includes(s.phase)
    ? {
      title: s.phase === 'outgoing' ? `${s.callId ? 'Ringing' : 'Calling'} ${s.peer?.name || ''}…`.replace(' …', '…')
        : s.group ? `Group call · ${(s.members || []).filter((m) => m.state === 'joined').length + 1} people` : s.peer?.name || 'Sellspark call',
      video: !!s.video, since: s.phase === 'active' ? s.startedAt : 0,
    }
    : null));
  onNativeHangUp('call', hangUp);
}
// who I am (the server's member list includes me) — set by the call screen
let myId = null;
export function setCallMe(id) { myId = id || null; }
