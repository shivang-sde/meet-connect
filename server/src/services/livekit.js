// ─────────────────────────────────────────────────────────────
// src/services/livekit.js  —  the LiveKit media server (Allatone Connect meetings)
// ─────────────────────────────────────────────────────────────
// Group meetings run on a self-hosted LiveKit server. HRMS never carries
// audio / video; it only:
//   token()        signs a short-lived pass for one person to one room
//                  (room = meeting id), with their name and role
//   mute()/kick()  host controls (LiveKit's server API)
//   endRoom()      closes the room for everyone
//   webhook()      checks LiveKit's signed events (joined / left / ended)
//   startRecording() / stopRecording()   LiveKit Egress records the room
//                  to an MP4 in RECORDINGS_DIR (a folder Egress and HRMS share)
// Settings:
//   LIVEKIT_URL         what browsers connect to, e.g. wss://meet.allatone.in
//   LIVEKIT_API_URL     what this server calls (default: LIVEKIT_URL as https)
//   LIVEKIT_API_KEY / LIVEKIT_API_SECRET   from livekit.yaml "keys"
//   EGRESS_OUTPUT_DIR   the folder as Egress sees it (default /out)
//   RECORDINGS_DIR      the same folder as HRMS sees it (default /recordings)
// ─────────────────────────────────────────────────────────────

const { AccessToken, TokenVerifier, RoomServiceClient, WebhookReceiver, TrackSource, EgressClient, EncodedFileOutput, EncodedFileType, DataPacket_Kind } = require('livekit-server-sdk');

const URL = () => process.env.LIVEKIT_URL || '';
const API_URL = () => process.env.LIVEKIT_API_URL || URL().replace(/^ws/, 'http');
const KEY = () => process.env.LIVEKIT_API_KEY || '';
const SECRET = () => process.env.LIVEKIT_API_SECRET || '';
const configured = () => !!(URL() && KEY() && SECRET());

let client = null;
let clientFor = '';
function rooms() {
  const sig = `${API_URL()}|${KEY()}`;
  if (!client || clientFor !== sig) { client = new RoomServiceClient(API_URL(), KEY(), SECRET()); clientFor = sig; }
  return client;
}

// One person can be in a meeting on several devices (laptop + phone, like Teams):
// a signed-in person's identity is "<user id>~<device>" — uidOf() gives the person.
const uidOf = (identity) => String(identity || '').split('~')[0];
// everyone in the room who is one of these people (all their devices)
async function identitiesFor(room, uids) {
  const want = new Set((uids || []).filter(Boolean).map(String));
  if (!want.size) return [];
  const list = await participants(room).catch(() => []);
  const out = list.map((p) => p.identity).filter((i) => want.has(uidOf(i)));
  return out.length ? out : [...want];   // nobody there (yet): the plain ids, as before
}
// A pass for one person: identity (user id~device, or guest:<id>), shown name, role.
// Publishing is on by default (meetings). Remote Desk view passes pass
// canPublish:false / canPublishData:false so a viewer-only grant cannot send
// keyboard/mouse data at all; control passes are minted only after the server
// has recorded CONTROL_ACTIVE consent (Phase 5.6).
async function token({ room, identity, name, role = 'attendee', guest = false, ttl = '12h', canPublish = true, canPublishData = true, canSubscribe = true }) {
  const at = new AccessToken(KEY(), SECRET(), { identity, name, ttl, metadata: JSON.stringify({ role, guest }) });
  at.addGrant({ roomJoin: true, room, canPublish, canSubscribe, canPublishData, canUpdateOwnMetadata: true });
  return at.toJwt();
}

async function mute(room, identity) {
  const p = await rooms().getParticipant(room, identity);
  const mic = (p.tracks || []).find((t) => t.source === TrackSource.MICROPHONE);
  if (!mic) return false;
  await rooms().mutePublishedTrack(room, identity, mic.sid, true);
  return true;
}
const kick = (room, identity) => rooms().removeParticipant(room, identity);
// a meeting pass we handed out → { identity, name, room } (throws if forged / expired)
async function verifyPass(jwtText) {
  const g = await new TokenVerifier(KEY(), SECRET()).verify(String(jwtText || ''));
  return { identity: g.sub, name: g.name || g.sub, room: g.video?.room };
}
// a message to everyone in the room (meeting chat) — reliable, on a topic
async function broadcast(room, topic, payload, onlyTo = null) {
  await rooms().sendData(room, new TextEncoder().encode(JSON.stringify(payload)), DataPacket_Kind.RELIABLE, { topic, ...(onlyTo ? { destinationIdentities: onlyTo } : {}) });
}
// someone's role changed (co-host) → their participant metadata follows
async function setRole(room, identity, role) {
  // every device of that person
  for (const id of await identitiesFor(room, [uidOf(identity)])) {
    try { await rooms().updateParticipant(room, id, { metadata: JSON.stringify({ role, guest: false }) }); } catch { /* not in the room now */ }
  }
}
// raised hand = participant attribute `hand` (time raised); the host can put it down
const lowerHand = (room, identity) => rooms().updateParticipant(room, identity, { attributes: { hand: '' } });
async function endRoom(room) {
  try { await rooms().deleteRoom(room); } catch (e) { if (!/not found|404/i.test(e.message || '')) throw e; }
}
// Who is in a room now ([] when the room doesn't exist; throws if LiveKit can't be reached)
async function participants(room) {
  try { return await rooms().listParticipants(room); } catch (e) {
    if (/not found|404|does not exist/i.test(e.message || '') || e.status === 404) return [];
    throw e;
  }
}

// ── Recording (LiveKit Egress) ──
let egress = null;
let egressFor = '';
function egresses() {
  const sig = `${API_URL()}|${KEY()}`;
  if (!egress || egressFor !== sig) { egress = new EgressClient(API_URL(), KEY(), SECRET()); egressFor = sig; }
  return egress;
}
const recordingsEnabled = () => configured() && process.env.RECORDINGS_ENABLED !== 'false';
const egressDir = () => (process.env.EGRESS_OUTPUT_DIR || '/out').replace(/\/+$/, '');
const recordingsDir = () => process.env.RECORDINGS_DIR || '/recordings';
// Records the whole room (speaker layout) into <dir>/<fileName>.mp4 —
// 720p, 24 fps, ~1.5 Mbit/s video: about half the size of LiveKit's default
async function startRecording(room, fileName) {
  const file = new EncodedFileOutput({ fileType: EncodedFileType.MP4, filepath: `${egressDir()}/${fileName}.mp4`, disableManifest: true });
  const { EncodingOptions } = require('livekit-server-sdk');
  const encodingOptions = new EncodingOptions({ width: 1280, height: 720, framerate: 24, videoBitrate: 1500, audioBitrate: 96, keyFrameInterval: 4 });
  return egresses().startRoomCompositeEgress(room, { file }, { layout: 'speaker', encodingOptions });
}
async function stopRecording(egressId) {
  try { return await egresses().stopEgress(egressId); } catch (e) {
    if (/not found|cannot be stopped|already|EGRESS_COMPLETE|EGRESS_ENDING|failed_precondition/i.test(e.message || '')) return null;
    throw e;
  }
}
const activeRecordings = (room) => egresses().listEgress({ roomName: room, active: true });

let receiver = null;
async function webhook(body, auth) {
  if (!receiver) receiver = new WebhookReceiver(KEY(), SECRET());
  return receiver.receive(body, auth);
}

module.exports = { uidOf, identitiesFor,
  configured, url: URL, token, mute, kick, lowerHand, endRoom, verifyPass, broadcast, setRole, participants, webhook,
  recordingsEnabled, recordingsDir, startRecording, stopRecording, activeRecordings,
};
