// ─────────────────────────────────────────────────────────────
// src/admin/CrmIdentitiesPanel.jsx  —  CRM-linked Connect identities
// ─────────────────────────────────────────────────────────────
// Shows what Connect actually knows: the mapping, its verification state, the
// workspace membership (if any) and the CRM lifecycle from Phase 3.4.
//
// There is deliberately no "verify" button: identity-verification policy is an
// open product decision (Phase 3.5, section 10), so the state is shown and an
// administrator is told it is pending — nothing here changes it.
// ─────────────────────────────────────────────────────────────

import { useState } from 'react';
import toast from 'react-hot-toast';
import { crmAdminApi, errorMessage } from './crmApi';
import {
  Badge, Card, Empty, ErrorNote, Field, Loading, Note, PrimaryButton, QuietButton, Select, Table, TextInput,
} from './ui';

const verificationTone = (status) => (status === 'verified' ? 'ok' : status === 'revoked' ? 'bad' : 'warn');
const isPlatformAdmin = typeof window !== 'undefined' && window.__PLATFORM_ADMIN__ === true;

export default function CrmIdentitiesPanel({ identities, sources, loading, error, reload }) {
  const [sourceTenant, setSourceTenant] = useState('');
  const [sourceUserId, setSourceUserId] = useState('');
  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState(null);
  const [searching, setSearching] = useState(false);
  const [principal, setPrincipal] = useState(null);
  const [saving, setSaving] = useState(false);
  const [verifying, setVerifying] = useState(false);

  const doVerify = async (identityId) => {
    if (!isPlatformAdmin) return;
    if (!confirm('Are you sure you want to verify this CRM identity? This will mark it as verified but does NOT grant Connect access. The identity must still have an active workspace membership to complete a handoff.')) return;
    setVerifying(true);
    try {
      await crmAdminApi.setIdentityVerification(identityId, { verified: true });
      toast.success('Identity verified — verification recorded. Membership and handoff eligibility remain separate.');
    } catch (err) {
      toast.error(errorMessage(err, 'Could not verify the identity'));
    } finally {
      setVerifying(false);
      await reload();
    }
  };

  const search = async (event) => {
    event.preventDefault();
    if (query.trim().length < 2) {
      toast.error('Type at least 2 characters');
      return;
    }
    setSearching(true);
    try {
      const result = await crmAdminApi.searchPrincipals(query.trim());
      setMatches(result.principals || []);
    } catch (err) {
      toast.error(errorMessage(err, 'Could not search Connect accounts'));
    } finally {
      setSearching(false);
    }
  };

  const register = async (event) => {
    event.preventDefault();
    if (!principal || !sourceTenant || !sourceUserId.trim()) return;
    setSaving(true);
    try {
      await crmAdminApi.registerIdentity(principal.id, {
        sourceTenantId: sourceTenant,
        sourceUserId: sourceUserId.trim(),
      });
      toast.success('Identity registered — it stays pending until an administrator verifies it');
      setSourceUserId('');
      setPrincipal(null);
      setMatches(null);
      setQuery('');
      await reload();
    } catch (err) {
      toast.error(errorMessage(err, 'Could not register the identity'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      {error && <ErrorNote onRetry={reload}>{error}</ErrorNote>}

      <Card
        title="CRM-linked identities"
        description="A directory record is not an identity, and an identity is not access. Each row shows the mapping Connect holds for one CRM user."
      >
        {loading ? <Loading /> : (identities || []).length === 0 ? (
          <Empty title="No CRM identity is linked yet">
            Directory snapshots from the CRM describe users; they never create or verify an identity. Register an existing Connect
            account against its CRM user below.
          </Empty>
        ) : (
          <Table head={['CRM user', 'CRM tenant', 'Connect account', 'Verification', 'Workspace', 'CRM lifecycle', 'Handoff']} caption="CRM-linked identities">
            {identities.map((i) => (
              <tr key={i.id} className="align-top">
                <td className="py-2.5 pr-3 break-all font-semibold text-slate-900">{i.sourceUserId}</td>
                <td className="py-2.5 pr-3 break-all text-slate-600">{i.crmTenant.crmTenantId}</td>
                <td className="py-2.5 pr-3">
                  <span className="block break-all text-slate-900">{i.principal.email}</span>
                  <span className="block text-[0.75rem] text-slate-500">{i.principal.displayName || '—'} · {i.principal.status}</span>
                </td>
                <td className="py-2.5 pr-3">
                  <Badge tone={verificationTone(i.verification.status)}>{i.verification.status}</Badge>
                  {i.verification.verifiedAt && <span className="mt-1 block text-[0.6875rem] text-slate-500">verified</span>}
                </td>
                <td className="py-2.5 pr-3">
                  {i.workspace ? (
                    <>
                      <span className="block text-slate-900">{i.workspace.name}</span>
                      <span className="block text-[0.75rem] text-slate-500">membership {i.workspace.membershipStatus || 'none'} · {i.workspace.membershipRole || 'no role'}</span>
                    </>
                  ) : <Badge tone="neutral">No workspace association</Badge>}
                </td>
                <td className="py-2.5 pr-3">
                  {i.lifecycle ? (
                    <>
                      <Badge tone={i.lifecycle.status === 'active' ? 'ok' : i.lifecycle.status === 'inactive' ? 'warn' : 'bad'}>{i.lifecycle.status}</Badge>
                      {i.lifecycle.pendingReconciliation && (
                        <span className="mt-1 block text-[0.6875rem] font-semibold text-amber-800">pending reconciliation{i.lifecycle.reason ? ` · ${i.lifecycle.reason}` : ''}</span>
                      )}
                    </>
                  ) : <span className="text-slate-500">No directory record</span>}
                </td>
                <td className="py-2.5">
                  <Badge tone={i.verification.canCompleteHandoff ? 'ok' : 'neutral'}>
                    {i.verification.canCompleteHandoff ? 'Can complete' : 'Cannot complete'}
                  </Badge>
                  {isPlatformAdmin && (
                    <QuietButton
                      onClick={() => doVerify(i.id)}
                      title="Verify identity"
                      className="ml-2"
                    >
                      <Check className="h-3.5 w-3.5" aria-hidden="true" />
                    </QuietButton>
                  )}
                </td>
              </tr>
            ))}
          </Table>
        )}
      </Card>

      <Card
        title="Register a CRM identity"
        description="Map one CRM user to an existing Connect account. The mapping is created as pending; verification is an open policy decision and is never automatic."
      >
        <form onSubmit={register} className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field id="identity-tenant" label="CRM tenant" hint="Only registered CRM tenants are listed.">
              <Select id="identity-tenant" value={sourceTenant} onChange={(e) => setSourceTenant(e.target.value)} required>
                <option value="">Choose a CRM tenant…</option>
                {(sources || []).map((s) => <option key={s.id} value={s.sourceTenantId}>{s.sourceTenantId}</option>)}
              </Select>
            </Field>
            <Field id="identity-source-user" label="CRM user identifier" hint="The user id as the CRM knows it — never an email address.">
              <TextInput id="identity-source-user" value={sourceUserId} onChange={(e) => setSourceUserId(e.target.value)} maxLength={191} required autoComplete="off" placeholder="CRM user UUID" />
            </Field>
          </div>

          <div className="rounded-xl border border-slate-200 p-3">
            <p className="mb-2 text-[0.8125rem] font-semibold text-slate-800">Connect account</p>
            {principal ? (
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="info">selected</Badge>
                <span className="break-all text-[0.875rem] text-slate-900">{principal.email}</span>
                <span className="text-[0.75rem] text-slate-500">{principal.displayName || '—'} · {principal.status} · {principal.activeMemberships} active membership(s)</span>
                <QuietButton onClick={() => setPrincipal(null)}>Change</QuietButton>
              </div>
            ) : (
              <div className="space-y-2">
                <div className="flex flex-wrap items-end gap-2">
                  <div className="min-w-[12rem] flex-1">
                    <label htmlFor="principal-search" className="mb-1 block text-[0.75rem] font-semibold uppercase tracking-wide text-slate-500">Find an existing account</label>
                    <TextInput id="principal-search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="email or name" autoComplete="off" />
                  </div>
                  <QuietButton onClick={search} disabled={searching}>{searching ? 'Searching…' : 'Search'}</QuietButton>
                </div>
                {matches && (matches.length === 0 ? (
                  <p className="text-[0.8125rem] text-slate-600">No Connect account matched. Connect accounts are created by a workspace administrator or by the platform — not from here.</p>
                ) : (
                  <ul className="divide-y divide-slate-100">
                    {matches.map((m) => (
                      <li key={m.id}>
                        <button type="button" onClick={() => { setPrincipal(m); setMatches(null); }} className="flex w-full flex-wrap items-center gap-2 py-2 text-left hover:bg-slate-50">
                          <span className="break-all text-[0.875rem] font-semibold text-slate-900">{m.email}</span>
                          <span className="text-[0.75rem] text-slate-500">{m.displayName || '—'} · {m.status} · {m.activeMemberships} active membership(s)</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                ))}
              </div>
            )}
          </div>

          <PrimaryButton type="submit" disabled={saving || !principal || !sourceTenant || !sourceUserId.trim()}>
            {saving ? 'Registering…' : 'Register identity (pending)'}
          </PrimaryButton>
        </form>
      </Card>

      <Note>
        A registered identity cannot complete a handoff until it is verified, its Connect account is active, and it has an active
        membership of the workspace the CRM tenant is linked to. Directory discovery does none of those things.
      </Note>
    </div>
  );
}
