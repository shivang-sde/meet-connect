// ─────────────────────────────────────────────────────────────
// src/admin/CrmAdminPage.jsx  —  CRM integration administration (/admin/crm)
// ─────────────────────────────────────────────────────────────
// Platform administrators only. The consequences of every action here are run
// by the server: this page hides what a caller must not use, but the backend
// decides (requirePlatformAdmin on every /api/admin route).
//
// What is shown is what Connect can actually establish:
//   handoff exchange, directory ingestion, the CRM exporter (manual trigger;
//   scheduled job opt-in) and a dedicated CRM directory credential exist;
//   identity verification and workspace membership remain manual.
// ─────────────────────────────────────────────────────────────

import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft, RefreshCw, ShieldCheck } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { crmAdminApi, errorMessage } from './crmApi';
import { Badge, Card, ErrorNote, Loading, Note, QuietButton } from './ui';
import CrmSourcesPanel from './CrmSourcesPanel';
import CrmIdentitiesPanel from './CrmIdentitiesPanel';
import CrmSyncPanel from './CrmSyncPanel';

const TABS = [
  ['overview', 'Overview'],
  ['sources', 'CRM tenants'],
  ['identities', 'Identities'],
  ['sync', 'Synchronization'],
];

const CAPABILITIES = [
  {
    name: 'CRM handoff issuance',
    status: 'external',
    detail: 'Issued by the CRM application with its own signing key. Connect cannot read or verify that configuration from here.',
  },
  {
    name: 'Connect handoff exchange',
    status: 'available',
    detail: 'POST /api/connect/exchange-crm-handoff verifies the CRM-signed token, then requires a verified identity and an active workspace membership.',
  },
  {
    name: 'CRM directory snapshot ingestion',
    status: 'available',
    detail: 'Snapshots posted to the CRM snapshot endpoint are recorded below. Ingestion grants nothing.',
  },
  {
    name: 'CRM directory exporter',
    status: 'available',
    detail: 'Implemented on the CRM side (manual trigger; scheduled job opt-in). Snapshots are posted here, including deleted users, and ingestion grants nothing.',
  },
  {
    name: 'CRM service-to-service authentication',
    status: 'available',
    detail: 'CRM uses a dedicated, hashed, scoped directory-read key (X-CRM-Directory-Key); Connect delivers batches with X-Connect-Secret.',
  },
  {
    name: 'Identity verification',
    status: 'pending',
    detail: 'Mappings are created pending. Who may verify, and on what evidence, is an open policy decision; this screen never verifies.',
  },
  {
    name: 'Workspace membership provisioning',
    status: 'manual',
    detail: 'Linking a CRM tenant names a workspace. Membership is still granted by that workspace’s own administration, never by linking.',
  },
];

const STATUS_TONE = {
  available: 'ok',
  manual: 'info',
  external: 'info',
  pending: 'warn',
  missing: 'neutral',
};

const STATUS_LABEL = {
  available: 'Available',
  manual: 'Manual',
  external: 'CRM-side',
  pending: 'Pending decision',
  missing: 'Not implemented',
};

export default function CrmAdminPage() {
  const { user, loading: authLoading } = useAuth();
  const [tab, setTab] = useState('overview');
  const [state, setState] = useState({
    sources: [], workspaces: [], identities: [], batches: [], discrepancies: [],
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const isPlatformAdmin = !!user?.isPlatformAdmin;

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [sources, workspaces, identities, batches, discrepancies] = await Promise.all([
        crmAdminApi.sourceTenants(),
        crmAdminApi.workspaces(),
        crmAdminApi.identities(),
        crmAdminApi.syncBatches(),
        crmAdminApi.discrepancies(),
      ]);
      setState({
        sources: sources.sourceTenants || [],
        workspaces: workspaces.workspaces || [],
        identities: identities.identities || [],
        batches: batches.batches || [],
        discrepancies: discrepancies.discrepancies || [],
      });
    } catch (err) {
      setError(errorMessage(err, 'Could not load the CRM integration state'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!authLoading && isPlatformAdmin) load();
    if (!authLoading && !isPlatformAdmin) setLoading(false);
  }, [authLoading, isPlatformAdmin, load]);

  const back = (
    <Link to="/chatapp" className="inline-flex items-center gap-1.5 rounded-xl px-2 py-1 text-[0.8125rem] font-semibold text-slate-600 hover:bg-slate-100">
      <ArrowLeft className="h-4 w-4" aria-hidden="true" /> Back to Connect
    </Link>
  );

  if (!authLoading && !isPlatformAdmin) {
    return (
      <div className="min-h-[100dvh] bg-slate-50 p-4">
        <div className="mx-auto max-w-2xl space-y-4">
          {back}
          <Card title="Platform administration only">
            <p className="text-[0.875rem] text-slate-700">
              CRM integration administration is a platform-level area. Your account does not have platform administrator rights, so
              there is nothing to show here. Ask a platform administrator if you need access.
            </p>
          </Card>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-[100dvh] bg-slate-50">
      <div className="mx-auto max-w-6xl space-y-4 p-3 sm:p-5">
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            {back}
            <h1 className="mt-1 flex items-center gap-2 text-xl font-bold text-slate-900 sm:text-2xl">
              <ShieldCheck className="h-6 w-6 text-blue-700" aria-hidden="true" />
              CRM integration
            </h1>
            <p className="mt-1 max-w-3xl text-[0.875rem] text-slate-600">
              What Connect holds for the Sellspark CRM: registered tenants, linked identities, directory snapshots and pending
              lifecycle discrepancies. Reading anything here grants no access.
            </p>
          </div>
          <QuietButton onClick={load} disabled={loading} aria-label="Refresh CRM integration data">
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" /> Refresh
          </QuietButton>
        </header>

        <nav aria-label="CRM integration sections" className="flex flex-wrap gap-1.5 rounded-2xl border border-slate-200 bg-white p-1.5">
          {TABS.map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setTab(key)}
              aria-current={tab === key ? 'page' : undefined}
              className={`rounded-xl px-3 py-2 text-[0.8125rem] font-semibold transition ${tab === key ? 'bg-blue-700 text-white shadow' : 'text-slate-600 hover:bg-slate-100'}`}
            >
              {label}
            </button>
          ))}
        </nav>

        {authLoading || (loading && tab === 'overview') ? <Card><Loading label="Loading integration state…" /></Card> : null}

        {tab === 'overview' && !authLoading && (
          <div className="space-y-4">
            {error && <ErrorNote onRetry={load}>{error}</ErrorNote>}

            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <Card><p className="text-[0.75rem] font-semibold uppercase tracking-wide text-slate-500">CRM tenants</p><p className="mt-1 text-2xl font-bold text-slate-900">{state.sources.length}</p><p className="text-[0.75rem] text-slate-500">{state.sources.filter((s) => s.link).length} linked to a workspace</p></Card>
              <Card><p className="text-[0.75rem] font-semibold uppercase tracking-wide text-slate-500">Linked identities</p><p className="mt-1 text-2xl font-bold text-slate-900">{state.identities.length}</p><p className="text-[0.75rem] text-slate-500">{state.identities.filter((i) => i.verification.status === 'verified').length} verified</p></Card>
              <Card><p className="text-[0.75rem] font-semibold uppercase tracking-wide text-slate-500">Snapshot batches</p><p className="mt-1 text-2xl font-bold text-slate-900">{state.batches.length}</p><p className="text-[0.75rem] text-slate-500">most recent first, manual ingestion</p></Card>
              <Card><p className="text-[0.75rem] font-semibold uppercase tracking-wide text-slate-500">Pending discrepancies</p><p className="mt-1 text-2xl font-bold text-slate-900">{state.discrepancies.length}</p><p className="text-[0.75rem] text-slate-500">policy decision required</p></Card>
            </div>

            <Card title="Integration capabilities" description="Only what the deployed system can actually do. Pending decisions stay pending.">
              <ul className="divide-y divide-slate-100">
                {CAPABILITIES.map((c) => (
                  <li key={c.name} className="flex flex-wrap items-start gap-2 py-2.5">
                    <Badge tone={STATUS_TONE[c.status]}>{STATUS_LABEL[c.status]}</Badge>
                    <div className="min-w-0 flex-1">
                      <p className="text-[0.875rem] font-semibold text-slate-900">{c.name}</p>
                      <p className="text-[0.8125rem] text-slate-600">{c.detail}</p>
                    </div>
                  </li>
                ))}
              </ul>
            </Card>

            <Note>
              Configuration that Connect cannot see is not reported as healthy: the CRM signing key, its trust distribution and the
              service credential are not configured or inspected from this page. Handoff availability for a given CRM tenant is only
              proven when a user completes one.
            </Note>
          </div>
        )}

        {tab === 'sources' && (
          <CrmSourcesPanel sources={state.sources} workspaces={state.workspaces} loading={loading} error={error} reload={load} />
        )}

        {tab === 'identities' && (
          <CrmIdentitiesPanel identities={state.identities} sources={state.sources} loading={loading} error={error} reload={load} />
        )}

        {tab === 'sync' && (
          <CrmSyncPanel batches={state.batches} discrepancies={state.discrepancies} loading={loading} error={error} reload={load} />
        )}
      </div>
    </div>
  );
}
