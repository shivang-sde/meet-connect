// ─────────────────────────────────────────────────────────────
// src/admin/ui.jsx  —  the few pieces the CRM administration screens share
// ─────────────────────────────────────────────────────────────
// Deliberately small: the Connect client has no separate admin design system,
// so these follow the chat's existing slate/blue Tailwind conventions.
// ─────────────────────────────────────────────────────────────

import { Loader2 } from 'lucide-react';

export const TONE = {
  ok: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  warn: 'bg-amber-50 text-amber-800 border-amber-200',
  bad: 'bg-rose-50 text-rose-700 border-rose-200',
  info: 'bg-blue-50 text-blue-700 border-blue-200',
  neutral: 'bg-slate-100 text-slate-700 border-slate-200',
};

export function Badge({ tone = 'neutral', children, title }) {
  return (
    <span title={title} className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[0.6875rem] font-semibold ${TONE[tone] || TONE.neutral}`}>
      {children}
    </span>
  );
}

export function Card({ title, description, actions, children }) {
  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:p-5">
      {(title || actions) && (
        <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            {title && <h2 className="text-[0.9375rem] font-bold text-slate-900">{title}</h2>}
            {description && <p className="mt-0.5 text-[0.8125rem] text-slate-600">{description}</p>}
          </div>
          {actions}
        </div>
      )}
      {children}
    </section>
  );
}

export function Loading({ label = 'Loading…' }) {
  return (
    <p className="flex items-center gap-2 py-6 text-[0.8125rem] text-slate-500" role="status">
      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />{label}
    </p>
  );
}

export function Empty({ title, children, action }) {
  return (
    <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50/60 p-4 text-center">
      <p className="text-[0.875rem] font-semibold text-slate-700">{title}</p>
      {children && <p className="mx-auto mt-1 max-w-prose text-[0.8125rem] text-slate-600">{children}</p>}
      {action && <div className="mt-3">{action}</div>}
    </div>
  );
}

export function ErrorNote({ children, onRetry }) {
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-[0.8125rem] text-rose-800" role="alert">
      <span className="min-w-0 flex-1">{children}</span>
      {onRetry && (
        <button type="button" onClick={onRetry} className="rounded-lg border border-rose-300 bg-white px-2.5 py-1 font-semibold text-rose-700 hover:bg-rose-100">
          Retry
        </button>
      )}
    </div>
  );
}

export function Note({ children }) {
  return <p className="rounded-xl bg-slate-50 px-3 py-2 text-[0.8125rem] text-slate-600">{children}</p>;
}

const FIELD = 'h-10 w-full rounded-xl border border-slate-200 bg-slate-50 px-3 text-[0.875rem] focus:border-blue-500 focus:bg-white focus:outline-none focus:ring-4 focus:ring-blue-500/10';

export function Field({ id, label, hint, children }) {
  return (
    <div className="min-w-0">
      <label htmlFor={id} className="mb-1 block text-[0.75rem] font-semibold uppercase tracking-wide text-slate-500">{label}</label>
      {children}
      {hint && <p className="mt-1 text-[0.75rem] text-slate-500">{hint}</p>}
    </div>
  );
}

export function TextInput(props) {
  return <input {...props} className={FIELD} />;
}

export function Select({ children, ...props }) {
  return <select {...props} className={FIELD}>{children}</select>;
}

export function PrimaryButton({ children, ...props }) {
  return (
    <button {...props} type={props.type || 'button'} className={`inline-flex min-h-10 items-center justify-center gap-2 rounded-xl bg-blue-700 px-4 text-[0.875rem] font-semibold text-white hover:bg-blue-800 disabled:cursor-not-allowed disabled:opacity-60 ${props.className || ''}`}>
      {children}
    </button>
  );
}

export function QuietButton({ children, ...props }) {
  return (
    <button {...props} type={props.type || 'button'} className={`inline-flex min-h-10 items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white px-3 text-[0.875rem] font-semibold text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-60 ${props.className || ''}`}>
      {children}
    </button>
  );
}

export function Table({ head, children, caption }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[42rem] border-collapse text-left text-[0.8125rem]">
        {caption && <caption className="sr-only">{caption}</caption>}
        <thead>
          <tr className="border-b border-slate-200 text-[0.6875rem] uppercase tracking-wide text-slate-500">
            {head.map((h) => <th key={h} scope="col" className="py-2 pr-3 font-semibold">{h}</th>)}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">{children}</tbody>
      </table>
    </div>
  );
}
