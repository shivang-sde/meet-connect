// ─────────────────────────────────────────────────────────────
// src/native/downloads.js  —  files made in the page, in Sellspark for Android
// ─────────────────────────────────────────────────────────────
// A web view can't save a blob: or data: link by itself (a normal link is handled
// by the app's download listener, MainActivity). Here those go to the SellsparkCall
// plugin (saveFile, 1.2.4+), which puts them in the phone's Downloads. On an older
// app, or on the website, the link behaves as it always did.
// ─────────────────────────────────────────────────────────────

import { Capacitor } from '@capacitor/core';

const native = () => { try { return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android'; } catch { return false; } };
const madeHere = (a) => /^(blob|data):/.test(a?.href || '');

const toBase64 = (blob) => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(String(r.result).split(',')[1] || '');
  r.onerror = () => reject(r.error);
  r.readAsDataURL(blob);
});

async function save(a) {
  const blob = await (await fetch(a.href)).blob();
  const name = a.getAttribute('download') || 'download';
  await Capacitor.Plugins.SellsparkCall.saveFile({ name, mime: blob.type || 'application/octet-stream', data: await toBase64(blob) });
}

export function installNativeDownloads() {
  if (!native() || window.__allatoneDownloads) return;
  window.__allatoneDownloads = true;
  const click = HTMLAnchorElement.prototype.click;
  const passing = new WeakSet();   // falling back to the normal click after a failure
  const take = (a) => save(a).catch((e) => {
    console.warn('Download:', e?.message || e);
    passing.add(a);
    click.call(a);
  });
  HTMLAnchorElement.prototype.click = function clickOrSave() {
    if (madeHere(this) && !passing.has(this)) { take(this); return undefined; }
    return click.call(this);
  };
  document.addEventListener('click', (e) => {
    const a = e.target?.closest?.('a[download]');
    if (!a || !madeHere(a) || passing.has(a)) return;
    e.preventDefault();
    take(a);
  }, true);
  // pages free the blob right after the click; saving reads it a moment later
  const revoke = URL.revokeObjectURL.bind(URL);
  URL.revokeObjectURL = (u) => { setTimeout(() => revoke(u), 60000); };
}
