// ─────────────────────────────────────────────────────────────
// src/meet/MeetingChat.jsx  —  the meeting's own chat, saved, with files
// ─────────────────────────────────────────────────────────────
// In the room (pass = the LiveKit pass, so outside guests can chat too):
// messages + files (25 MB) are saved with the meeting; new ones arrive as
// LiveKit data on topic 'allatone-chat'. After the meeting (no pass) the
// invited Sellspark team reads it on the meeting page — read-only.
// New messages also come from a re-check every 15 s and whenever the panel
// opens (a data message can be missed while someone reconnects).
//   <MeetingChat code pass? room? open? onNew? dark? readOnly? onClose? />
// ─────────────────────────────────────────────────────────────

import { useEffect, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { Camera, Download, FileText, Loader2, Lock, MessageSquare, Paperclip, Send, X } from 'lucide-react';
import CameraCapture from '../chat/CameraCapture';
import { meetApi } from '../api/endpoints';
import { uidOf } from './identity';

const time = (d) => (d ? new Date(d).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' }) : '');   // India time
const size = (b) => (!b ? '' : b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);

// LiveKit data → messages (only inside a room)
export function useMeetingChatFeed(room, onMessage) {
  useEffect(() => {
    if (!room) return undefined;
    const on = (payload, _p, _k, topic) => {
      if (topic !== 'allatone-chat') return;
      try { onMessage(JSON.parse(new TextDecoder().decode(payload))); } catch { /* not ours */ }
    };
    room.on('dataReceived', on);
    return () => { room.off('dataReceived', on); };
  }, [room, onMessage]);
}

export default function MeetingChat({ code, pass, room, open = true, onNew, dark = false, readOnly = false, onClose, className = '' }) {
  const [list, setList] = useState(null);
  const [me, setMe] = useState(null);
  const [text, setText] = useState('');
  const [file, setFile] = useState(null);
  const [camera, setCamera] = useState(false);   // photo / video straight from the camera
  const [to, setTo] = useState('');   // '' = everyone, else one person's identity
  const [people, setPeople] = useState([]);
  useEffect(() => {
    if (!room) return undefined;
    // one entry a person (they may be in on several devices), not yourself on another device
    const read = () => {
      const mine = uidOf(room.localParticipant?.identity);
      const seen = new Map();
      for (const p of room.remoteParticipants.values()) {
        const id = uidOf(p.identity);
        if (/^EG_/.test(p.identity) || id === mine || seen.has(id)) continue;
        seen.set(id, { id, name: p.name || id });
      }
      setPeople([...seen.values()]);
    };
    read();
    room.on('participantConnected', read).on('participantDisconnected', read);
    return () => { room.off('participantConnected', read).off('participantDisconnected', read); };
  }, [room]);
  const [busy, setBusy] = useState(false);
  const end = useRef(null);
  const fileRef = useRef(null);
  const seen = useRef(new Set());
  const onNewRef = useRef(onNew);
  onNewRef.current = onNew;
  // a message we didn't have yet (live data, re-check, or our own send)
  const add = useRef((m) => {
    if (seen.current.has(m.id)) return;
    seen.current.add(m.id);
    setList((l) => [...(l || []), m].sort((x, y) => x.id - y.id));
    onNewRef.current?.(m);
  });
  const load = useRef(null);
  load.current = (first) => meetApi.chat(code, pass).then((r) => {
    const msgs = r.data.data.messages;
    setMe(r.data.data.me);
    if (first) { msgs.forEach((m) => seen.current.add(m.id)); setList(msgs); } else msgs.forEach((m) => add.current(m));
  });

  useEffect(() => {
    load.current(true).catch((e) => { setList([]); if (e?.response?.status !== 403) toast.error('Couldn’t load the meeting chat'); });
  }, [code, pass]);
  useMeetingChatFeed(room, add.current);
  useEffect(() => {
    if (readOnly || !pass) return undefined;
    const t = setInterval(() => load.current(false).catch(() => {}), 15000);
    return () => clearInterval(t);
  }, [readOnly, pass]);
  useEffect(() => { if (open && list) load.current(false).catch(() => {}); }, [open]);   // eslint-disable-line react-hooks/exhaustive-deps
  // scroll only the message list (scrollIntoView would also scroll the page around it)
  useEffect(() => { const box = end.current?.parentElement; if (box) box.scrollTop = box.scrollHeight; }, [list?.length]);

  async function send(e) {
    e?.preventDefault();
    if (!text.trim() && !file) return;
    setBusy(true);
    try {
      const target = people.find((p) => p.id === to);
      const r = await meetApi.chatSend(code, { text: text.trim(), file, to: target?.id, toName: target?.name }, pass);
      add.current(r.data.data);
      setText(''); setFile(null); if (fileRef.current) fileRef.current.value = '';
    } catch (er) { toast.error(er?.response?.data?.message || 'Couldn’t send'); } finally { setBusy(false); }
  }

  const c = dark
    ? { box: 'bg-[#1d1d1f] text-white', line: 'border-white/10', sub: 'text-white/50', mine: 'bg-emerald-600 text-white', theirs: 'bg-white/10 text-white', input: 'bg-[#141416] text-white placeholder:text-white/30', btn: 'text-white/70 hover:bg-white/10' }
    : { box: 'bg-white text-slate-900', line: 'border-slate-100', sub: 'text-slate-500', mine: 'bg-blue-100 text-slate-900', theirs: 'bg-slate-100 text-slate-900', input: 'bg-slate-50 text-slate-800 placeholder:text-slate-400', btn: 'text-slate-500 hover:bg-slate-100' };
  return (
    <section className={`flex min-h-0 flex-col ${c.box} ${className}`} aria-label="Meeting chat">
      <div className={`flex items-center gap-2 border-b px-4 py-3 ${c.line}`}>
        <MessageSquare className="h-5 w-5 text-emerald-500" />
        <h3 className="flex-1 text-[0.9375rem] font-bold">Meeting chat</h3>
        {onClose && <button type="button" onClick={onClose} aria-label="Close chat" className={`rounded-lg p-1.5 ${c.btn}`}><X className="h-4 w-4" /></button>}
      </div>
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
        {!list ? <Loader2 className="mx-auto mt-6 h-5 w-5 animate-spin opacity-60" /> : !list.length ? (
          <p className={`px-3 py-8 text-center text-[0.875rem] ${c.sub}`}>{readOnly ? 'Nobody wrote in this meeting’s chat.' : 'Messages and files you share here are saved with the meeting.'}</p>
        ) : list.map((m) => {
          const mine = m.identity === me;
          if (m.system) return <p key={m.id} className={`py-0.5 text-center text-[0.6875rem] ${c.sub}`}>{m.body} · {time(m.at)}</p>;
          return (
            <div key={m.id} className={`flex flex-col ${mine ? 'items-end' : 'items-start'}`}>
              <span className={`mb-0.5 flex items-center gap-1 text-[0.6875rem] ${c.sub}`}>{m.to && <><Lock className="h-3 w-3" />{mine ? `Private to ${m.toName || 'them'} · ` : 'Private · '}</>}{mine ? '' : `${m.name} · `}{time(m.at)}</span>
              <div className={`max-w-[85%] rounded-2xl px-3 py-2 text-[0.875rem] ${mine ? c.mine : c.theirs}`}>
                {m.body && <p className="whitespace-pre-wrap break-words">{m.body}</p>}
                {m.file && (
                  <a href={meetApi.chatFileUrl(code, m.id, pass, true)} target="_blank" rel="noopener noreferrer" className="mt-1 flex items-center gap-2 rounded-xl bg-black/10 px-2.5 py-2 hover:bg-black/20" title="Download">
                    <FileText className="h-5 w-5 shrink-0" />
                    <span className="min-w-0 flex-1"><span className="block truncate font-semibold">{m.file.name}</span><span className="block text-[0.6875rem] opacity-70">{size(m.file.size)}</span></span>
                    <Download className="h-4 w-4 shrink-0" />
                  </a>
                )}
              </div>
            </div>
          );
        })}
        <div ref={end} />
      </div>
      {!readOnly && (
        <form onSubmit={send} className={`border-t p-2.5 ${c.line}`}>
          {file && <p className={`mb-1.5 flex items-center gap-2 truncate rounded-lg px-2 py-1 text-[0.75rem] ${c.theirs}`}><Paperclip className="h-3.5 w-3.5" /><span className="min-w-0 flex-1 truncate">{file.name} · {size(file.size)}</span><button type="button" onClick={() => { setFile(null); if (fileRef.current) fileRef.current.value = ''; }} aria-label="Remove file"><X className="h-3.5 w-3.5" /></button></p>}
          {people.length > 0 && (
            <label className={`mb-1.5 flex items-center gap-2 text-[0.75rem] ${c.sub}`}>To
              <select value={to} onChange={(e) => setTo(e.target.value)} aria-label="Send to" className={`h-8 min-w-0 flex-1 rounded-lg px-2 text-[0.8125rem] focus:outline-none ${c.input}`}>
                <option value="">Everyone</option>
                {people.map((p) => <option key={p.id} value={p.id}>{p.name} (private)</option>)}
              </select>
            </label>
          )}
          <div className="flex items-center gap-1.5">
            <input ref={fileRef} type="file" className="hidden" aria-label="Attach a file" onChange={(e) => { const f = e.target.files?.[0]; if (f && f.size > 25 * 1048576) { toast.error('Files up to 25 MB'); e.target.value = ''; return; } setFile(f || null); }} />
            <button type="button" onClick={() => fileRef.current?.click()} aria-label="Attach a file" title="Attach a file (up to 25 MB)" className={`rounded-lg p-2 ${c.btn}`}><Paperclip className="h-4 w-4" /></button>
            <button type="button" onClick={() => setCamera(true)} aria-label="Camera — take a photo or record a video" title="Take a photo or record a video" className={`rounded-lg p-2 ${c.btn}`}><Camera className="h-4 w-4" /></button>
            {camera && <CameraCapture z="z-[200]" onClose={() => setCamera(false)} onDone={(f) => { setFile(f); setCamera(false); }} />}
            <input value={text} onChange={(e) => setText(e.target.value)} maxLength={4000} placeholder={to ? `Private message to ${people.find((p) => p.id === to)?.name || 'them'}…` : 'Message everyone…'} aria-label="Message"
              className={`h-10 min-w-0 flex-1 rounded-xl px-3 text-[0.875rem] focus:outline-none focus:ring-2 focus:ring-emerald-500/30 ${c.input}`} />
            <button type="submit" disabled={busy || (!text.trim() && !file)} aria-label="Send" className="rounded-xl bg-emerald-600 p-2.5 text-white hover:bg-emerald-700 disabled:opacity-40">{busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}</button>
          </div>
        </form>
      )}
    </section>
  );
}
