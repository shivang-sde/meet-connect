// ─────────────────────────────────────────────────────────────
// src/api/endpoints.js  —  Sellspark Connect API calls in one place
// ─────────────────────────────────────────────────────────────
// Only what Connect uses: sign-in, chat, meetings, presence, alert calls,
// reminders. Same paths as in Sellspark HRMS (the Connect server serves them).
// ─────────────────────────────────────────────────────────────

import api from './axios';
import { deviceId } from '../meet/identity';
import { unlockHeader } from './chatUnlock';

// ── Auth ─────────────────────────────────────────────────────
export const authApi = {
  login: (email, password) => api.post('/auth/login', { email, password }),
  mfaVerify: (mfaToken, code) => api.post('/auth/mfa/verify', { mfaToken, code }),   // two-factor sign-in (authenticator app)
  logout: () => api.post('/auth/logout'),
  refresh: () => api.post('/auth/refresh'),
  getMe: () => api.get('/auth/me'),
  // Phase 1: a person can belong to more than one workspace; the session remembers
  // which one it is working in (the server still checks membership on every call).
  workspaces: () => api.get('/auth/workspaces'),
  selectWorkspace: (workspaceId) => api.post('/auth/workspace', { workspaceId }),
};

// ── Source handoff (HRMS / CRM) ─────────────────────────────
export const connectApi = {
  exchangeHandoff: (token) => api.post('/connect/exchange-handoff', { token }),
  exchangeCrmHandoff: (token) => api.post('/connect/exchange-crm-handoff', { token }),
};

// ── People ───────────────────────────────────────────────────
export const peopleApi = {
  photoUrl: (userId) => `${api.defaults.baseURL}/people/${userId}/photo`,
};

// ── Sellspark Connect (live updates: src/chat/chatSocket.js) ──
export const chatApi = {
  conversations: () => api.get('/chat/conversations'),
  // my chat folders (private)
  folders: () => api.get('/chat/folders'),
  createFolder: (data) => api.post('/chat/folders', data),                 // { name, color, conversationIds }
  updateFolder: (id, data) => api.patch(`/chat/folders/${id}`, data),
  deleteFolder: (id) => api.delete(`/chat/folders/${id}`),
  folderChats: (id, data) => api.put(`/chat/folders/${id}/chats`, data),   // { add, remove }
  takeOutOfFolder: (conversationId) => api.delete(`/chat/folders/chats/${conversationId}`),
  starMessage: (id, starred) => api.post(`/chat/messages/${id}/star`, { starred }, { headers: unlockHeader() }),   // ⭐ a message for me
  starred: () => api.get('/chat/starred', { headers: unlockHeader() }),                                            // my starred messages
  conversation: (id) => api.get(`/chat/conversations/${id}`),
  unread: () => api.get('/chat/unread'),
  people: (q, limit) => api.get('/chat/people', { params: { q, limit } }),
  files: (params) => api.get('/chat/files', { params }),
  calls: () => api.get('/chat/calls'),
  callDetail: (id) => api.get(`/chat/calls/${id}`),            // who was in a call, and when
  callsSeen: () => api.post('/chat/calls/seen'),          // missed calls seen (tab badge drops)
  activity: () => api.get('/chat/activity'),            // ring-ins, join requests, missed calls
  activityRead: () => api.post('/chat/activity/read'),
  storage: () => api.get('/chat/storage'),
  chatFiles: (id, params) => api.get(`/chat/conversations/${id}/files`, { params }),
  chatLinks: (id) => api.get(`/chat/conversations/${id}/links`),
  search: (q, conversationId) => api.get('/chat/search', { params: { q, conversationId }, headers: unlockHeader() }),
  direct: (userId) => api.post('/chat/direct', { userId }),
  createGroup: (data) => api.post('/chat/groups', data),
  channels: () => api.get('/chat/channels'),
  createChannel: (data) => api.post('/chat/channels', data),
  joinChannel: (id) => api.post(`/chat/channels/${id}/join`),
  rename: (id, data) => api.patch(`/chat/conversations/${id}`, data),
  prefs: (id, data) => api.patch(`/chat/conversations/${id}/me`, data, { headers: unlockHeader() }),
  // locked chats: my chat PIN (unlock → a 15-min token, see api/chatUnlock.js)
  lockStatus: () => api.get('/chat/lock'),
  setLockPin: (pin, currentPin) => api.put('/chat/lock/pin', { pin, currentPin }),
  unlock: (pin) => api.post('/chat/lock/unlock', { pin }),
  resetLock: (password) => api.post('/chat/lock/reset', { password }),
  addPeople: (id, userIds) => api.post(`/chat/conversations/${id}/members`, { userIds }),
  removePerson: (id, userId) => api.delete(`/chat/conversations/${id}/members/${userId}`),
  setRole: (id, userId, role) => api.patch(`/chat/conversations/${id}/members/${userId}/role`, { role }),
  messages: (id, params) => api.get(`/chat/conversations/${id}/messages`, { params, headers: unlockHeader() }),
  send: (id, fields, files = [], onProgress) => {
    const fd = new FormData();
    Object.entries(fields).forEach(([k, v]) => { if (v !== undefined && v !== null && v !== '') fd.append(k, typeof v === 'string' ? v : JSON.stringify(v)); });
    files.forEach((f) => fd.append('files', f.file || f, f.name || f.file?.name));
    return api.post(`/chat/conversations/${id}/messages`, fd, { headers: { 'Content-Type': 'multipart/form-data' }, timeout: 0, onUploadProgress: onProgress });
  },
  read: (id, lastId) => api.post(`/chat/conversations/${id}/read`, { lastId }),
  seenBy: (messageId) => api.get(`/chat/messages/${messageId}/seen`),   // { seen: [{ id, name, at }], waiting: [{ id, name }] }
  edit: (id, text) => api.patch(`/chat/messages/${id}`, { text }),
  remove: (id) => api.delete(`/chat/messages/${id}`),
  react: (id, emoji) => api.post(`/chat/messages/${id}/reactions`, { emoji }),
  forward: (id, conversationIds, userIds) => api.post(`/chat/messages/${id}/forward`, { conversationIds, userIds }),
  fileUrl: (id, download) => `${api.defaults.baseURL}/chat/files/${id}${download ? '?download=1' : ''}`,
};

// Alert calls — URL down / urgent broadcast ring like a call
export const alertCallsApi = {
  get: (id) => api.get(`/alert-calls/${id}`),
  ack: (id) => api.post(`/alert-calls/${id}/ack`),
  decline: (id) => api.post(`/alert-calls/${id}/decline`),
  join: (id) => api.post(`/alert-calls/${id}/join`),
  snooze: (id, minutes) => api.post(`/alert-calls/${id}/snooze`, { minutes }),
};

// Reminders — ring like a call at the set time (Sellspark Connect → Reminders)
export const remindersApi = {
  list: () => api.get('/reminders'),
  create: (data) => api.post('/reminders', data),
  update: (id, data) => api.put(`/reminders/${id}`, data),
  remove: (id) => api.delete(`/reminders/${id}`),
};

// ── Sellspark Connect meetings (LiveKit) ──
export const meetApi = {
  list: () => api.get('/meet'),
  config: () => api.get('/meet/config'),
  settings: () => api.get('/meet/settings'),             // Settings → Meetings (reminders)
  create: (data) => api.post('/meet', data),
  now: (conversationId, title, quiet = false) => api.post('/meet/now', { conversationId, title, quiet }),   // quiet: no "started a meeting" pop-up (a call that became a meeting rings instead)
  details: (code) => api.get(`/meet/${code}/details`),
  update: (code, data) => api.patch(`/meet/${code}`, data),
  cancel: (code) => api.delete(`/meet/${code}`),
  info: (code, t) => api.get(`/meet/${code}`, { params: t ? { t } : undefined }),
  join: (code, data) => api.post(`/meet/${code}/join`, { ...(data || {}), device: deviceId() }),   // device: laptop + phone can both be in
  knock: (code, name) => api.post(`/meet/${code}/knock`, { name }),
  knockStatus: (code, id, secret) => api.get(`/meet/${code}/knock/${id}`, { params: { secret } }),
  guest: (code, name, email, g) => api.post(`/meet/${code}/guest`, { name, email, g }),   // email optional; g = the host's guest link
  guestVerify: (code, requestId, otp) => api.post(`/meet/${code}/guest/verify`, { requestId, code: otp, device: deviceId() }),
  groups: () => api.get('/meet/groups'),
  groupPeople: (kind, id) => api.get(`/meet/groups/${kind}/${id}`),
  forItem: (params) => api.get('/meet/for', { params }),
  calendar: (from, to) => api.get('/meet/calendar', { params: { from, to } }),
  rsvpInfo: (token) => api.get(`/meet/rsvp/${token}`),
  rsvpSet: (token, response) => api.post(`/meet/rsvp/${token}`, { response }),
  respond: (code, response) => api.post(`/meet/${code}/respond`, { response }),
  knocks: (code) => api.get(`/meet/${code}/knocks`),
  decide: (code, id, admit) => api.post(`/meet/${code}/knocks/${id}`, { admit }),
  mute: (code, identity) => api.post(`/meet/${code}/mute`, { identity }),
  lowerHand: (code, identity) => api.post(`/meet/${code}/lower-hand`, { identity }),
  // the meeting's saved chat (pass = the LiveKit pass in the room; none after the meeting)
  chat: (code, pass) => api.get(`/meet/${code}/chat`, { headers: pass ? { 'x-meet-token': pass } : {} }),
  chatSend: (code, { text, file, to, toName }, pass) => {
    const fd = new FormData();
    if (text) fd.append('text', text);
    if (to) { fd.append('to', to); fd.append('toName', toName || ''); }   // private message
    if (file) fd.append('file', file, file.name);
    return api.post(`/meet/${code}/chat`, fd, { headers: { 'Content-Type': 'multipart/form-data', ...(pass ? { 'x-meet-token': pass } : {}) }, timeout: 0 });
  },
  chatFileUrl: (code, id, pass, download) => `${api.defaults.baseURL}/meet/${code}/chat/${id}/file?${[pass ? `mt=${encodeURIComponent(pass)}` : '', download ? 'download=1' : ''].filter(Boolean).join('&')}`,
  cohost: (code, userId, on) => api.post(`/meet/${code}/cohost`, { userId, on }),   // host: make / unmake a co-host
  cohosts: (code) => api.get(`/meet/${code}/cohosts`),
  inviteEmail: (code, email, name) => api.post(`/meet/${code}/invite-email`, { email, name }),
  guestLink: (code, on = true) => api.post(`/meet/${code}/guest-link`, { on }),   // host: { link }
  saveAgenda: (code, items) => api.put(`/meet/${code}/agenda`, { items }),   // [{ text, done }]
  pull: (code, userIds, fromCall = false) => api.post(`/meet/${code}/pull`, { userIds, fromCall }),   // ring people into the meeting
  ringAnswer: (code, fromId, accepted, busy) => api.post(`/meet/${code}/ring-answer`, { fromId, accepted, busy: !!busy }),   // busy: I took another call
  remove: (code, identity) => api.post(`/meet/${code}/remove`, { identity }),
  end: (code) => api.post(`/meet/${code}/end`),
  startRecording: (code) => api.post(`/meet/${code}/record`),
  stopRecording: (code) => api.post(`/meet/${code}/record/stop`),
  recordings: (code) => api.get(`/meet/${code}/recordings`),
  allRecordings: () => api.get('/meet/recordings'),
  recordingUrl: (id, download) => `${api.defaults.baseURL}/meet/recordings/${id}/file${download ? '?download=1' : ''}`,
  deleteRecording: (id) => api.delete(`/meet/recordings/${id}`),
  notes: (code) => api.get(`/meet/${code}/notes`),
  saveNotes: (code, data) => api.put(`/meet/${code}/notes`, data),
};

// my own status (everyone's comes over the live connection: chat/presence.jsx)
export const presenceApi = {
  me: () => api.get('/presence/me'),
  set: (status, until) => api.put('/presence/me', { status, until }),   // status null = back to automatic
};
