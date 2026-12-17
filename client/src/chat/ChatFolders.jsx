// ─────────────────────────────────────────────────────────────
// src/chat/ChatFolders.jsx  —  Sellspark Connect: my chat folders
// ─────────────────────────────────────────────────────────────
// Private folders (name + colour) that group some of my chats in the chat list:
//   FolderRow       the folder line (open / close, ⋯ rename · colour · delete)
//   FolderDialog    new folder / rename + colour (optionally with chats to put in)
//   MoveMenu        "Move to folder" — pick a folder or make a new one
// Server: controllers/chatFolderController.js (/api/chat/folders).
// ─────────────────────────────────────────────────────────────

import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { Check, ChevronRight, Folder, FolderOpen, FolderPlus, Loader2, MoreHorizontal, Pencil, Trash2, X } from 'lucide-react';
import { chatApi } from '../api/endpoints';
import { err } from './chatShared';

export const FOLDER_COLORS = {
  amber: ['bg-amber-100', 'text-amber-600', 'border-amber-300', 'bg-amber-400'],
  blue: ['bg-blue-100', 'text-blue-600', 'border-blue-300', 'bg-blue-500'],
  emerald: ['bg-emerald-100', 'text-emerald-600', 'border-emerald-300', 'bg-emerald-500'],
  rose: ['bg-rose-100', 'text-rose-600', 'border-rose-300', 'bg-rose-500'],
  violet: ['bg-violet-100', 'text-violet-600', 'border-violet-300', 'bg-violet-500'],
  orange: ['bg-orange-100', 'text-orange-600', 'border-orange-300', 'bg-orange-500'],
  cyan: ['bg-cyan-100', 'text-cyan-700', 'border-cyan-300', 'bg-cyan-500'],
  slate: ['bg-slate-200', 'text-slate-600', 'border-slate-300', 'bg-slate-500'],
};
export const toneOf = (color) => FOLDER_COLORS[color] || FOLDER_COLORS.amber;

export function FolderRow({ folder, count, unread, open, onToggle, onEdit, onDelete }) {
  const [menu, setMenu] = useState(false);
  const [bg, fg] = toneOf(folder.color);
  const Icon = open ? FolderOpen : Folder;
  useEffect(() => {
    if (!menu) return undefined;
    const away = (e) => { if (!e.target.closest?.('[data-folder-menu]')) setMenu(false); };
    window.addEventListener('mousedown', away);
    return () => window.removeEventListener('mousedown', away);
  }, [menu]);
  return (
    <div className="group/folder relative">
      <button type="button" onClick={onToggle} aria-expanded={open} aria-label={`Folder ${folder.name}, ${count} chat${count === 1 ? '' : 's'}`}
        className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left transition hover:bg-slate-50">
        <span className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl ${bg} ${fg}`}><Icon className="h-[1.375rem] w-[1.375rem]" fill="currentColor" fillOpacity={0.18} /></span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[0.9375rem] font-bold text-slate-900">{folder.name}</span>
          <span className="block text-[0.75rem] text-slate-500">{count} chat{count === 1 ? '' : 's'}</span>
        </span>
        {unread > 0 && <span className="flex h-5 min-w-[1.25rem] shrink-0 items-center justify-center rounded-full bg-blue-600 px-1.5 text-[0.6875rem] font-bold text-white">{unread}</span>}
        <ChevronRight className={`h-4 w-4 shrink-0 text-slate-400 transition ${open ? 'rotate-90' : ''}`} />
      </button>
      <button type="button" onClick={(e) => { e.stopPropagation(); setMenu((m) => !m); }} aria-label={`Options for folder ${folder.name}`} title="Folder options"
        className="absolute right-9 top-1/2 hidden -translate-y-1/2 rounded-lg p-1 text-slate-500 hover:bg-white hover:text-slate-800 sm:block sm:opacity-0 sm:group-hover/folder:opacity-100">
        <MoreHorizontal className="h-4 w-4" />
      </button>
      {menu && (
        <div data-folder-menu role="menu" className="absolute right-2 top-12 z-[80] w-48 rounded-xl border border-slate-200 bg-white p-1 shadow-xl">
          <button type="button" role="menuitem" onClick={() => { setMenu(false); onEdit(); }} className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-[0.875rem] text-slate-700 hover:bg-slate-50"><Pencil className="h-4 w-4" />Rename / colour</button>
          <button type="button" role="menuitem" onClick={() => { setMenu(false); onDelete(); }} className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-[0.875rem] text-red-600 hover:bg-red-50"><Trash2 className="h-4 w-4" />Delete folder</button>
        </div>
      )}
    </div>
  );
}

// new folder / rename + colour; conversationIds: chats to put in when it's made
export function FolderDialog({ folder, conversationIds = [], onClose, onSaved }) {
  const [name, setName] = useState(folder?.name || '');
  const [color, setColor] = useState(folder?.color || 'amber');
  const [busy, setBusy] = useState(false);
  async function save(e) {
    e?.preventDefault();
    setBusy(true);
    try {
      const r = folder ? await chatApi.updateFolder(folder.id, { name, color }) : await chatApi.createFolder({ name, color, conversationIds });
      toast.success(r.data.message); onSaved(r.data.data.folders);
    } catch (x) { toast.error(err(x, 'Could not save the folder')); } finally { setBusy(false); }
  }
  return (
    <div className="fixed inset-0 z-[95] flex items-center justify-center bg-slate-900/40 p-4" role="dialog" aria-modal="true" aria-label={folder ? 'Edit folder' : 'New folder'} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <form onSubmit={save} className="w-full max-w-sm rounded-2xl bg-white p-5 shadow-2xl">
        <div className="mb-4 flex items-center gap-3">
          <span className={`flex h-11 w-11 items-center justify-center rounded-xl ${toneOf(color)[0]} ${toneOf(color)[1]}`}><FolderPlus className="h-5 w-5" /></span>
          <h3 className="flex-1 text-[1.125rem] font-bold text-slate-900">{folder ? 'Edit folder' : 'New folder'}</h3>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded-lg p-1 text-slate-500 hover:bg-slate-100"><X className="h-5 w-5" /></button>
        </div>
        <label className="block"><span className="mb-1 block text-[0.8125rem] font-semibold text-slate-700">Folder name</span>
          <input autoFocus value={name} maxLength={60} onChange={(e) => setName(e.target.value)} placeholder="e.g. Alert" className="h-10 w-full rounded-xl border border-slate-300 px-3 text-[0.9375rem] focus:border-blue-500 focus:outline-none" /></label>
        <span className="mb-1.5 mt-3 block text-[0.8125rem] font-semibold text-slate-700">Colour</span>
        <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Colour">
          {Object.entries(FOLDER_COLORS).map(([k, [, , , dot]]) => (
            <button key={k} type="button" role="radio" aria-checked={color === k} aria-label={k} onClick={() => setColor(k)} className={`flex h-8 w-8 items-center justify-center rounded-full ${dot} text-white ring-offset-2 ${color === k ? 'ring-2 ring-slate-900' : ''}`}>{color === k && <Check className="h-4 w-4" />}</button>
          ))}
        </div>
        {!folder && conversationIds.length > 0 && <p className="mt-3 text-[0.8125rem] text-slate-600">{conversationIds.length} chat{conversationIds.length === 1 ? '' : 's'} will go in.</p>}
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" onClick={onClose} className="h-10 rounded-xl border border-slate-200 px-4 text-[0.875rem] font-semibold text-slate-700 hover:bg-slate-50">Cancel</button>
          <button type="submit" disabled={busy || !name.trim()} className="inline-flex h-10 items-center gap-2 rounded-xl bg-blue-600 px-4 text-[0.875rem] font-semibold text-white hover:bg-blue-700 disabled:opacity-50">{busy && <Loader2 className="h-4 w-4 animate-spin" />}{folder ? 'Save' : 'Make folder'}</button>
        </div>
      </form>
    </div>
  );
}

// "Move to folder": my folders + New folder; ids = the chats to move
export function MoveMenu({ folders, ids, current, onClose, onMoved, onNew }) {
  const [busy, setBusy] = useState(null);
  async function move(f) {
    setBusy(f.id);
    try { const r = await chatApi.folderChats(f.id, { add: ids }); toast.success(r.data.message); onMoved(r.data.data.folders); } catch (x) { toast.error(err(x, 'Could not move')); setBusy(null); }
  }
  return (
    <div className="fixed inset-0 z-[95] flex items-center justify-center bg-slate-900/40 p-4" role="dialog" aria-modal="true" aria-label="Move to folder" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="w-full max-w-sm overflow-hidden rounded-2xl bg-white shadow-2xl">
        <div className="flex items-center border-b border-slate-100 px-5 py-3">
          <h3 className="flex-1 font-bold text-slate-900">Move {ids.length} chat{ids.length === 1 ? '' : 's'} to…</h3>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded-lg p-1 hover:bg-slate-100"><X className="h-5 w-5" /></button>
        </div>
        <ul className="max-h-80 overflow-y-auto p-2">
          {folders.map((f) => {
            const [bg, fg] = toneOf(f.color);
            return (
              <li key={f.id}>
                <button type="button" disabled={!!busy || f.id === current} onClick={() => move(f)} className="flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left hover:bg-slate-50 disabled:opacity-50">
                  <span className={`flex h-9 w-9 items-center justify-center rounded-lg ${bg} ${fg}`}><Folder className="h-4 w-4" fill="currentColor" fillOpacity={0.18} /></span>
                  <span className="min-w-0 flex-1 truncate font-semibold text-slate-800">{f.name}</span>
                  {f.id === current ? <span className="text-[0.75rem] text-slate-400">Here now</span> : busy === f.id ? <Loader2 className="h-4 w-4 animate-spin text-blue-600" /> : <span className="text-[0.75rem] text-slate-400">{f.conversationIds.length}</span>}
                </button>
              </li>
            );
          })}
          <li>
            <button type="button" onClick={onNew} className="flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left font-semibold text-blue-700 hover:bg-blue-50">
              <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-blue-50"><FolderPlus className="h-4 w-4" /></span>New folder…
            </button>
          </li>
        </ul>
      </div>
    </div>
  );
}
