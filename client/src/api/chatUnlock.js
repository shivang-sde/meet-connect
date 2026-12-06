// ─────────────────────────────────────────────────────────────
// src/api/chatUnlock.js  —  locked chats: the unlock token + which chats are locked
// ─────────────────────────────────────────────────────────────
// Entering the chat PIN gives a 15-minute token (kept in memory only — a reload
// locks again); chat calls send it as X-Chat-Unlock. lockedIds lets pop-ups
// hide a locked chat's text.
//   useChatLock() → { unlocked, lockedIds:Set, hasPin }
// ─────────────────────────────────────────────────────────────

import { useSyncExternalStore } from 'react';

let s = { token: null, exp: 0, lockedIds: new Set(), hasPin: false };
const subs = new Set();
const emit = () => { s = { ...s }; subs.forEach((f) => f()); };
let timer = null;

export const unlockHeader = () => (s.token && s.exp > Date.now() ? { 'X-Chat-Unlock': s.token } : {});
export const isUnlocked = () => !!s.token && s.exp > Date.now();
export function setUnlocked(token, exp) {
  s.token = token; s.exp = exp; emit();
  clearTimeout(timer);
  timer = setTimeout(lockAgain, Math.max(0, exp - Date.now()));
}
export function lockAgain() { clearTimeout(timer); s.token = null; s.exp = 0; emit(); }
export function setLockInfo({ lockedIds, hasPin } = {}) {
  if (Array.isArray(lockedIds)) s.lockedIds = new Set(lockedIds);
  if (typeof hasPin === 'boolean') s.hasPin = hasPin;
  emit();
}
export const isLockedChat = (id) => s.lockedIds.has(id);

export function useChatLock() {
  const v = useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => s);
  return { unlocked: !!v.token && v.exp > Date.now(), lockedIds: v.lockedIds, hasPin: v.hasPin };
}
