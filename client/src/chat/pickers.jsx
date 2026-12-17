// ─────────────────────────────────────────────────────────────
// src/chat/pickers.jsx  —  dialog + people picker (Sellspark Connect chats and meetings)
// ─────────────────────────────────────────────────────────────

import { useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import { Check, CheckCheck, Forward, Loader2, Search, Users, X } from 'lucide-react';
import { chatApi, meetApi } from '../api/endpoints';
import { Avatar, KindTag, err } from './chatShared';

export function Modal({ title, onClose, children, footer, z = 'z-[90]' }) {
  return (
    <div className={`fixed inset-0 ${z} flex items-center justify-center bg-slate-900/40 p-4`} role="dialog" aria-modal="true" aria-label={title}>
      <div className="flex max-h-[85vh] w-full max-w-md flex-col overflow-hidden rounded-2xl bg-white text-slate-900 shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-100 px-5 py-3"><h3 className="font-bold text-slate-900">{title}</h3><button type="button" onClick={onClose} aria-label="Close" className="rounded-lg p-1 hover:bg-slate-100"><X className="h-5 w-5" /></button></div>
        <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
        {footer && <div className="flex justify-end gap-2 border-t border-slate-100 px-5 py-3">{footer}</div>}
      </div>
    </div>
  );
}

export function PeoplePicker({ title, multi = false, exclude = [], staffOnly = false, onClose, onPick, embedded = false, onChange, z }) {
  const [q, setQ] = useState('');
  const [list, setList] = useState(null);
  const [picked, setPicked] = useState([]);
  const [busy, setBusy] = useState(false);
  // multi: "Select all" and "Add a project team / group" (projects + groups from Schedule a meeting)
  const [teams, setTeams] = useState(null);
  const [teamBusy, setTeamBusy] = useState(false);
  useEffect(() => { if (multi) meetApi.groups().then((r) => setTeams(r.data.data)).catch(() => setTeams(null)); }, [multi]);
  useEffect(() => {
    let on = true;
    const t = setTimeout(() => chatApi.people(q.trim(), multi ? 500 : undefined).then((r) => on && setList(r.data.data.filter((p) => !exclude.includes(p.id) && (!staffOnly || p.kind === 'staff')))).catch(() => on && setList([])), 250);
    return () => { on = false; clearTimeout(t); };
  }, [q]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { onChange?.(picked); }, [picked]); // eslint-disable-line react-hooks/exhaustive-deps
  const addMany = (people) => setPicked((x) => { const have = new Set(x.map((y) => y.id)); return [...x, ...people.filter((p) => !have.has(p.id) && !exclude.includes(p.id) && (!staffOnly || p.kind === 'staff'))]; });
  // "Select all employees": staff only (clients are added one by one, never by accident)
  const staffList = (list || []).filter((p) => p.kind === 'staff');
  const allOn = multi && !!staffList.length && staffList.every((p) => picked.some((x) => x.id === p.id));
  async function addTeam(v) {
    if (!v) return;
    const [kind, id] = v.split(':');
    setTeamBusy(true);
    try {
      const r = await meetApi.groupPeople(kind, id);
      const people = (r.data.data || []).filter((p) => !exclude.includes(p.id) && p.kind === 'staff');   // the team, not the client's contacts
      addMany(people);
      const name = kind === 'project' ? teams.projects.find((x) => x.id === id)?.name : teams.chats.find((x) => x.id === id)?.name;
      toast.success(people.length ? `${name}: ${people.length} ${people.length === 1 ? 'person' : 'people'} picked` : `No one new in ${name}`);
    } catch (e) { toast.error(err(e, 'Could not load that team')); } finally { setTeamBusy(false); }
  }
  const toggle = (p) => (multi ? setPicked((x) => (x.some((y) => y.id === p.id) ? x.filter((y) => y.id !== p.id) : [...x, p])) : (async () => { setBusy(true); await onPick([p]); setBusy(false); })());
  const body = (
    <div className="p-4">
      <label className="relative block">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
        <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search by name, email or company" aria-label="Search people" className="h-10 w-full rounded-xl border border-slate-200 bg-slate-50 pl-9 pr-3 text-[0.875rem] text-slate-900 placeholder:text-slate-400 focus:border-emerald-500 focus:bg-white focus:outline-none" />
      </label>
      {multi && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button type="button" disabled={!staffList.length} onClick={() => (allOn ? setPicked((x) => x.filter((y) => !staffList.some((p) => p.id === y.id))) : addMany(staffList))}
            className={`inline-flex h-9 items-center gap-1.5 rounded-xl border px-3 text-[0.8125rem] font-semibold disabled:opacity-50 ${allOn ? 'border-emerald-500 bg-emerald-50 text-emerald-800' : 'border-slate-200 text-slate-700 hover:bg-slate-50'}`}>
            <CheckCheck className="h-4 w-4" />{allOn ? 'Unselect all' : `Select all employees${staffList.length ? ` (${staffList.length})` : ''}`}
          </button>
          {teams && (teams.projects?.length > 0 || teams.chats?.length > 0) && (
            <label className="relative inline-flex min-w-[12rem] flex-1 items-center">
              <Users className="pointer-events-none absolute left-2.5 h-4 w-4 text-slate-400" />
              <select value="" disabled={teamBusy} onChange={(e) => addTeam(e.target.value)} aria-label="Add a project team or group"
                className="h-9 w-full rounded-xl border border-slate-200 bg-white pl-8 pr-2 text-[0.8125rem] text-slate-700 focus:border-emerald-500 focus:outline-none">
                <option value="">{teamBusy ? 'Adding…' : 'Add a project team or group…'}</option>
                {teams.projects?.length > 0 && <optgroup label="Project teams">{teams.projects.map((pr) => <option key={pr.id} value={`project:${pr.id}`}>{pr.name}{pr.code ? ` (${pr.code})` : ''} · {pr.team}</option>)}</optgroup>}
                {teams.chats?.length > 0 && <optgroup label="Groups & channels">{teams.chats.map((c) => <option key={c.id} value={`chat:${c.id}`}>{c.name} · {c.members}</option>)}</optgroup>}
              </select>
            </label>
          )}
          {picked.length > 0 && <span className="text-[0.75rem] font-semibold text-emerald-700">{picked.length} picked</span>}
        </div>
      )}
      {multi && picked.length > 0 && <div className="mt-3 flex max-h-28 flex-wrap gap-1.5 overflow-y-auto">{picked.map((p) => <span key={p.id} className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[0.75rem] font-semibold text-emerald-800">{p.name}<button type="button" onClick={() => toggle(p)} aria-label={`Remove ${p.name}`}><X className="h-3 w-3" /></button></span>)}</div>}
      <ul className="mt-3 max-h-80 overflow-y-auto">
        {!list ? <li className="px-2 py-4 text-center text-[0.875rem] text-slate-500"><Loader2 className="mx-auto h-5 w-5 animate-spin" /></li>
          : !list.length ? <li className="px-2 py-6 text-center text-[0.875rem] text-slate-500">No one found{q ? '' : ' you can message yet'}.</li>
            : list.map((p) => {
              const on = picked.some((x) => x.id === p.id);
              return (
                <li key={p.id}>
                  <button type="button" disabled={busy} onClick={() => toggle(p)} className={`flex w-full items-center gap-3 rounded-xl px-2 py-2 text-left ${on ? 'bg-emerald-50' : 'hover:bg-slate-50'}`}>
                    <Avatar person={p} size="h-9 w-9" text="text-[0.75rem]" online={p.online} />
                    <span className="min-w-0 flex-1"><span className="flex items-center gap-1.5 text-[0.875rem] font-semibold text-slate-800"><span className="truncate">{p.name}</span><KindTag person={p} /></span><span className="block truncate text-[0.75rem] text-slate-500">{p.company || p.designation || p.email}</span></span>
                    {multi && <span className={`flex h-5 w-5 items-center justify-center rounded-full border ${on ? 'border-emerald-600 bg-emerald-600 text-white' : 'border-slate-300'}`}>{on && <Check className="h-3.5 w-3.5" />}</span>}
                  </button>
                </li>
              );
            })}
      </ul>
    </div>
  );
  if (embedded) return body;
  return (
    <Modal title={title} onClose={onClose} z={z} footer={multi ? <><button type="button" onClick={onClose} className="h-10 rounded-xl border border-slate-200 px-4 text-[0.875rem] font-semibold text-slate-700 hover:bg-slate-50">Cancel</button><button type="button" disabled={!picked.length || busy} onClick={async () => { setBusy(true); await onPick(picked); setBusy(false); }} className="h-10 rounded-xl bg-emerald-600 px-4 text-[0.875rem] font-semibold text-white hover:bg-emerald-700 disabled:opacity-50">Add {picked.length || ''}</button></> : null}>
      {body}
    </Modal>
  );
}

// ── Forward a message: pick chats (groups, channels, 1:1s) and / or people ──
// Forward a message — or, with send / title / what, anything else into chats (Drive → "Send in Connect")
export function ForwardDialog({ message, onClose, onDone, send: sendTo, title = 'Forward message', what: whatText, action = 'Forward' }) {
  const [q, setQ] = useState('');
  const [convs, setConvs] = useState(null);
  const [people, setPeople] = useState([]);
  const [picked, setPicked] = useState([]);   // { key, convId?, userId?, label }
  const [busy, setBusy] = useState(false);
  useEffect(() => { chatApi.conversations().then((r) => setConvs(r.data.data.conversations || [])).catch(() => setConvs([])); }, []);
  useEffect(() => {
    if (!q.trim()) { setPeople([]); return undefined; }
    const t = setTimeout(() => chatApi.people(q.trim()).then((r) => setPeople(r.data.data)).catch(() => setPeople([])), 250);
    return () => clearTimeout(t);
  }, [q]);
  const rows = useMemo(() => {
    const term = q.trim().toLowerCase();
    const chats = (convs || []).filter((c) => !term || `${c.name} ${c.other?.email || ''}`.toLowerCase().includes(term))
      .map((c) => ({ key: `c:${c.id}`, convId: c.id, label: c.kind === 'channel' ? `# ${c.name}` : c.name, sub: c.kind === 'direct' ? (c.other?.designation || c.other?.email || 'Chat') : `${c.memberCount} members`, conv: c }));
    const inDirect = new Set((convs || []).filter((c) => c.kind === 'direct').map((c) => c.other?.id));
    const more = people.filter((p) => !inDirect.has(p.id)).map((p) => ({ key: `u:${p.id}`, userId: p.id, label: p.name, sub: p.company || p.designation || p.email, person: p }));
    return [...chats, ...more].slice(0, 60);
  }, [convs, people, q]);
  const on = (r) => picked.some((x) => x.key === r.key);
  const toggle = (r) => setPicked((x) => (on(r) ? x.filter((y) => y.key !== r.key) : x.length >= 20 ? x : [...x, r]));
  async function send() {
    setBusy(true);
    try {
      const convIds = picked.filter((x) => x.convId).map((x) => x.convId); const userIds = picked.filter((x) => x.userId).map((x) => x.userId);
      const r = sendTo ? await sendTo(convIds, userIds) : await chatApi.forward(message.id, convIds, userIds);
      toast.success(r.data.message); onDone?.(r.data.data.conversationIds); onClose();
    } catch (e) { toast.error(err(e, `Could not ${action.toLowerCase()}`)); setBusy(false); }
  }
  const what = whatText || !message ? whatText : message.body ? message.body.slice(0, 160) : message.kind === 'voice' ? '🎤 Voice message' : `📎 ${message.attachments?.length || 1} file${message.attachments?.length === 1 ? '' : 's'}`;
  return (
    <Modal title={title} onClose={onClose}
      footer={<><button type="button" onClick={onClose} className="h-10 rounded-xl border border-slate-200 px-4 text-[0.875rem] font-semibold text-slate-700 hover:bg-slate-50">Cancel</button>
        <button type="button" disabled={!picked.length || busy} onClick={send} className="inline-flex h-10 items-center gap-1.5 rounded-xl bg-emerald-600 px-4 text-[0.875rem] font-semibold text-white hover:bg-emerald-700 disabled:opacity-50">{busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Forward className="h-4 w-4" />}{action}{picked.length ? ` to ${picked.length}` : ''}</button></>}>
      <div className="p-4">
        <p className="mb-3 line-clamp-3 rounded-xl border-l-4 border-emerald-400 bg-slate-50 px-3 py-2 text-[0.8125rem] text-slate-600">{what}</p>
        <label className="relative block">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search chats, groups or people" aria-label="Search chats or people" className="h-10 w-full rounded-xl border border-slate-200 bg-slate-50 pl-9 pr-3 text-[0.875rem] text-slate-900 placeholder:text-slate-400 focus:border-emerald-500 focus:bg-white focus:outline-none" />
        </label>
        {picked.length > 0 && <div className="mt-3 flex flex-wrap gap-1.5">{picked.map((p) => <span key={p.key} className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[0.75rem] font-semibold text-emerald-800">{p.label}<button type="button" onClick={() => toggle(p)} aria-label={`Remove ${p.label}`}><X className="h-3 w-3" /></button></span>)}</div>}
        <ul className="mt-3 max-h-80 overflow-y-auto" aria-label="Chats and people">
          {!convs ? <li className="px-2 py-4 text-center"><Loader2 className="mx-auto h-5 w-5 animate-spin text-slate-400" /></li>
            : !rows.length ? <li className="px-2 py-6 text-center text-[0.875rem] text-slate-500">Nothing found.</li>
              : rows.map((r) => (
                <li key={r.key}>
                  <button type="button" onClick={() => toggle(r)} aria-pressed={on(r)} className={`flex w-full items-center gap-3 rounded-xl px-2 py-2 text-left ${on(r) ? 'bg-emerald-50' : 'hover:bg-slate-50'}`}>
                    {r.conv ? <Avatar conv={r.conv} size="h-9 w-9" /> : <Avatar person={r.person} size="h-9 w-9" text="text-[0.75rem]" />}
                    <span className="min-w-0 flex-1"><span className="block truncate text-[0.875rem] font-semibold text-slate-800">{r.label}</span><span className="block truncate text-[0.75rem] text-slate-500">{r.sub}</span></span>
                    <span className={`flex h-5 w-5 items-center justify-center rounded-full border ${on(r) ? 'border-emerald-600 bg-emerald-600 text-white' : 'border-slate-300'}`}>{on(r) && <Check className="h-3.5 w-3.5" />}</span>
                  </button>
                </li>
              ))}
        </ul>
      </div>
    </Modal>
  );
}
