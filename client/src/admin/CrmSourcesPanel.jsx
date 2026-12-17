// ─────────────────────────────────────────────────────────────
// src/admin/CrmSourcesPanel.jsx  —  registered CRM tenants and their link
// ─────────────────────────────────────────────────────────────
// Registration and linking use the existing Phase 3.3 administration APIs.
// Nothing here creates a workspace, a principal, a membership or a session.
// ─────────────────────────────────────────────────────────────

import { useState } from 'react';
import toast from 'react-hot-toast';
import { crmAdminApi, errorMessage, formatWhen } from './crmApi';
import {
  Badge, Card, Empty, ErrorNote, Field, Loading, Note, PrimaryButton, QuietButton, Select, Table, TextInput,
} from './ui';

export default function CrmSourcesPanel({ sources, workspaces, loading, error, reload }) {
  const [tenantId, setTenantId] = useState('');
  const [registering, setRegistering] = useState(false);

  const [linkTenant, setLinkTenant] = useState('');
  const [linkWorkspace, setLinkWorkspace] = useState('');
  const [linking, setLinking] = useState(false);
  const [confirmLink, setConfirmLink] = useState(false);

  const [confirmUnlink, setConfirmUnlink] = useState(null);
  const [unlinking, setUnlinking] = useState(false);

  const unlinked = (sources || []).filter((s) => !s.link);

  const register = async (event) => {
    event.preventDefault();
    const value = tenantId.trim();
    if (!value) return;
    setRegistering(true);
    try {
      await crmAdminApi.registerSourceTenant(value);
      toast.success('CRM source tenant registered');
      setTenantId('');
      await reload();
    } catch (err) {
      toast.error(errorMessage(err, 'Could not register the source tenant'));
    } finally {
      setRegistering(false);
    }
  };

  const link = async () => {
    if (!linkTenant || !linkWorkspace) return;
    setLinking(true);
    try {
      await crmAdminApi.linkSourceTenant(linkWorkspace, linkTenant);
      toast.success('CRM source tenant linked to the workspace');
      setLinkTenant('');
      setLinkWorkspace('');
      setConfirmLink(false);
      await reload();
    } catch (err) {
      toast.error(errorMessage(err, 'Could not link the source tenant'));
    } finally {
      setLinking(false);
    }
  };

  const unlink = async (linkId) => {
    setUnlinking(true);
    try {
      await crmAdminApi.unlinkSourceTenant(linkId);
      toast.success('Link removed');
      setConfirmUnlink(null);
      await reload();
    } catch (err) {
      toast.error(errorMessage(err, 'Could not remove the link'));
    } finally {
      setUnlinking(false);
    }
  };

  return (
    <div className="space-y-4">
      {error && <ErrorNote onRetry={reload}>{error}</ErrorNote>}

      <Card
        title="Registered CRM tenants"
        description="A registered CRM tenant identifies the CRM organisation whose users may be linked to a Connect account. Registering it does not link it to a workspace and grants nothing."
      >
        {loading ? <Loading /> : (sources || []).length === 0 ? (
          <Empty title="No CRM tenant is registered yet">
            Register the CRM organisation&apos;s tenant identifier below. Handoffs from that CRM tenant stay refused until it is registered, linked to a workspace, and the user has a verified identity with an active membership.
          </Empty>
        ) : (
          <Table head={['CRM tenant', 'Registration', 'Workspace link', 'Identities', 'Lifecycle', 'Last sync', '']} caption="Registered CRM source tenants">
            {sources.map((s) => (
              <tr key={s.id} className="align-top">
                <td className="py-2.5 pr-3">
                  <span className="block break-all font-semibold text-slate-900">{s.sourceTenantId}</span>
                  <span className="block text-[0.75rem] text-slate-500">registered {formatWhen(s.registeredAt)}</span>
                </td>
                <td className="py-2.5 pr-3"><Badge tone={s.status === 'active' ? 'ok' : 'warn'}>{s.status}</Badge></td>
                <td className="py-2.5 pr-3">
                  {s.link ? (
                    <>
                      <span className="block font-semibold text-slate-900">{s.link.workspaceName}</span>
                      <span className="block text-[0.75rem] text-slate-500">linked {formatWhen(s.link.linkedAt)} · workspace {s.link.workspaceStatus}</span>
                    </>
                  ) : <Badge tone="neutral">Not linked</Badge>}
                </td>
                <td className="py-2.5 pr-3">
                  <span className="block">{s.identityCount} identity(ies)</span>
                  <span className="block text-[0.75rem] text-slate-500">{s.verifiedIdentityCount} verified</span>
                </td>
                <td className="py-2.5 pr-3">
                  {s.pendingReconciliationCount > 0
                    ? <Badge tone="warn">{s.pendingReconciliationCount} pending</Badge>
                    : <span className="text-slate-500">{s.directoryRecordCount} record(s)</span>}
                </td>
                <td className="py-2.5 pr-3 text-slate-600">{formatWhen(s.lastSyncCompletedAt)}</td>
                <td className="py-2.5">
                  {s.link && (confirmUnlink === s.link.linkId ? (
                    <span className="flex flex-wrap gap-1.5">
                      <button type="button" disabled={unlinking} onClick={() => unlink(s.link.linkId)} className="rounded-lg bg-rose-600 px-2.5 py-1 text-[0.75rem] font-semibold text-white hover:bg-rose-700 disabled:opacity-60">Confirm unlink</button>
                      <button type="button" onClick={() => setConfirmUnlink(null)} className="rounded-lg border border-slate-200 px-2.5 py-1 text-[0.75rem] font-semibold text-slate-700 hover:bg-slate-50">Cancel</button>
                    </span>
                  ) : (
                    <button type="button" onClick={() => setConfirmUnlink(s.link.linkId)} className="rounded-lg border border-slate-200 px-2.5 py-1 text-[0.75rem] font-semibold text-slate-700 hover:bg-slate-50">Unlink</button>
                  ))}
                  {confirmUnlink === s.link?.linkId && (
                    <span className="mt-1 block max-w-[14rem] text-[0.6875rem] text-amber-800">
                      Users of this CRM tenant can no longer complete a handoff. Identities, verification states and workspace memberships are not changed.
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </Table>
        )}
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Register a CRM tenant" description="The CRM tenant identifier comes from the CRM (a UUID there). It is not an email domain and is never matched by email.">
          <form onSubmit={register} className="space-y-3">
            <Field id="crm-source-tenant" label="CRM tenant identifier" hint="1–191 characters. Registering twice is refused.">
              <TextInput id="crm-source-tenant" value={tenantId} onChange={(e) => setTenantId(e.target.value)} maxLength={191} required placeholder="e.g. 6f1c… (CRM tenant UUID)" autoComplete="off" />
            </Field>
            <PrimaryButton type="submit" disabled={registering || !tenantId.trim()}>
              {registering ? 'Registering…' : 'Register tenant'}
            </PrimaryButton>
          </form>
        </Card>

        <Card title="Link a tenant to a workspace" description="Linking tells Connect which workspace this CRM tenant's verified users belong to. It does not add members and does not verify identities.">
          {unlinked.length === 0 ? (
            <Empty title="Nothing to link" >Register a CRM tenant first, or every registered tenant is already linked.</Empty>
          ) : (
            <div className="space-y-3">
              <Field id="crm-link-tenant" label="CRM tenant">
                <Select id="crm-link-tenant" value={linkTenant} onChange={(e) => { setLinkTenant(e.target.value); setConfirmLink(false); }} required>
                  <option value="">Choose a CRM tenant…</option>
                  {unlinked.map((s) => <option key={s.id} value={s.sourceTenantId}>{s.sourceTenantId}</option>)}
                </Select>
              </Field>
              <Field id="crm-link-workspace" label="Connect workspace">
                <Select id="crm-link-workspace" value={linkWorkspace} onChange={(e) => { setLinkWorkspace(e.target.value); setConfirmLink(false); }} required>
                  <option value="">Choose a workspace…</option>
                  {(workspaces || []).map((w) => <option key={w.id} value={w.id}>{w.name}{w.status === 'active' ? '' : ` (${w.status})`}</option>)}
                </Select>
              </Field>

              {confirmLink ? (
                <div className="space-y-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-[0.8125rem] text-amber-900">
                  <p>Link <strong className="break-all">{linkTenant}</strong> to <strong>{workspaces.find((w) => w.id === linkWorkspace)?.name}</strong>?</p>
                  <p>A CRM tenant can be linked to one workspace only. Handoffs for this tenant resolve to that workspace after this change.</p>
                  <div className="flex flex-wrap gap-2">
                    <PrimaryButton onClick={link} disabled={linking}>{linking ? 'Linking…' : 'Confirm link'}</PrimaryButton>
                    <QuietButton onClick={() => setConfirmLink(false)}>Cancel</QuietButton>
                  </div>
                </div>
              ) : (
                <PrimaryButton onClick={() => setConfirmLink(true)} disabled={!linkTenant || !linkWorkspace}>Link tenant</PrimaryButton>
              )}
            </div>
          )}
        </Card>
      </div>

      <Note>
        Source registration and linking are platform-administration actions. A workspace administrator cannot see or change these
        records, and neither action gives a person access on its own.
      </Note>
    </div>
  );
}
