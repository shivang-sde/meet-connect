// ─────────────────────────────────────────────────────────────
// src/admin/CrmSyncPanel.jsx  —  what Connect actually received, and what is pending
// ─────────────────────────────────────────────────────────────
// Snapshot-only: the CRM has no exporter, no change feed and no incremental
// cursor, so nothing here is real-time and there is no "sync now" control.
// Lifecycle discrepancies are shown, not acted on: revoke / suspend /
// reactivate / transfer are open product decisions.
// ─────────────────────────────────────────────────────────────

import { Badge, Card, Empty, ErrorNote, Loading, Note, Table } from './ui';
import { formatWhen } from './crmApi';

const statusTone = (batch) => {
  if (batch.status === 'completed') return batch.outcome === 'success' ? 'ok' : 'info';
  if (batch.status === 'partial') return 'warn';
  if (batch.status === 'failed') return 'bad';
  return 'neutral';
};

export default function CrmSyncPanel({ batches, discrepancies, loading, error, reload }) {
  return (
    <div className="space-y-4">
      {error && <ErrorNote onRetry={reload}>{error}</ErrorNote>}

      <Card
        title="Synchronization batches"
        description="Each row is one snapshot the CRM posted to Connect. Connect never pulls from the CRM, and nothing is scheduled."
      >
        {loading ? <Loading /> : (batches || []).length === 0 ? (
          <Empty title="No snapshot has been received">
            The CRM-side directory exporter is not implemented, so Connect has nothing to show until a complete directory snapshot is
            posted to the CRM snapshot endpoint by the CRM platform.
          </Empty>
        ) : (
          <Table head={['Received', 'CRM tenant', 'Sync / batch', 'Result', 'Snapshot', 'Counts', 'Failure']} caption="CRM directory synchronization batches">
            {batches.map((b) => (
              <tr key={b.id} className="align-top">
                <td className="py-2.5 pr-3 text-slate-600">{formatWhen(b.startedAt)}</td>
                <td className="py-2.5 pr-3 break-all text-slate-700">{b.sourceTenant.crmTenantId}</td>
                <td className="py-2.5 pr-3">
                  <span className="block break-all font-semibold text-slate-900">{b.syncId}</span>
                  <span className="block break-all text-[0.75rem] text-slate-500">{b.batchKey}</span>
                </td>
                <td className="py-2.5 pr-3">
                  <Badge tone={statusTone(b)}>{b.status}</Badge>
                  {b.outcome && <span className="mt-1 block text-[0.6875rem] text-slate-500">outcome {b.outcome}</span>}
                  {b.tenantStatus && <span className="mt-0.5 block text-[0.6875rem] text-slate-500">CRM tenant {b.tenantStatus}</span>}
                </td>
                <td className="py-2.5 pr-3">
                  {b.snapshotComplete ? <Badge tone="info">complete snapshot</Badge> : <Badge tone="neutral">incomplete</Badge>}
                  {b.hasMore && <span className="mt-1 block text-[0.6875rem] text-slate-500">more pages expected</span>}
                  {!b.snapshotComplete && <span className="mt-1 block text-[0.6875rem] text-slate-500">absence is not inferred</span>}
                </td>
                <td className="py-2.5 pr-3 text-slate-700">
                  <span className="block">{b.counts.received} received · {b.counts.created} new · {b.counts.updated} changed</span>
                  <span className="block text-[0.75rem] text-slate-500">
                    {b.counts.rejected} rejected · {b.counts.lifecycle} lifecycle · {b.counts.missing} missing · {b.counts.pendingReconciliation} pending
                  </span>
                </td>
                <td className="py-2.5 text-slate-600">{b.failureReason || '—'}</td>
              </tr>
            ))}
          </Table>
        )}
      </Card>

      <Card
        title="Pending lifecycle discrepancies"
        description="CRM users whose source state is inactive or deleted, or that were absent from a complete snapshot. Access has not been changed for any of them."
      >
        {loading ? <Loading /> : (discrepancies || []).length === 0 ? (
          <Empty title="Nothing is pending reconciliation">
            No CRM lifecycle state currently disagrees with what Connect holds.
          </Empty>
        ) : (
          <Table head={['CRM user', 'CRM tenant', 'Source state', 'Reason', 'Linked identity', 'Last seen', 'Action']} caption="Pending CRM lifecycle discrepancies">
            {discrepancies.map((d) => (
              <tr key={`${d.sourceTenant.sourceTenantRowId}:${d.sourceUserId}`} className="align-top">
                <td className="py-2.5 pr-3 break-all font-semibold text-slate-900">{d.sourceUserId}</td>
                <td className="py-2.5 pr-3 break-all text-slate-700">{d.sourceTenant.crmTenantId}</td>
                <td className="py-2.5 pr-3">
                  <Badge tone={d.sourceLifecycle === 'active' ? 'ok' : d.sourceLifecycle === 'inactive' ? 'warn' : 'bad'}>{d.sourceLifecycle}</Badge>
                </td>
                <td className="py-2.5 pr-3 text-slate-600">{d.reason || '—'}</td>
                <td className="py-2.5 pr-3">
                  {d.identity ? (
                    <>
                      <span className="block break-all text-slate-900">{d.identity.principalEmail || d.identity.principalId}</span>
                      <span className="block text-[0.75rem] text-slate-500">verification {d.identity.verificationStatus}</span>
                    </>
                  ) : <Badge tone="neutral">Not linked</Badge>}
                </td>
                <td className="py-2.5 pr-3 text-slate-600">{formatWhen(d.lastSeenAt)}</td>
                <td className="py-2.5 text-[0.75rem] font-semibold text-amber-800">Policy pending — decided outside this screen</td>
              </tr>
            ))}
          </Table>
        )}
      </Card>

      <Note>
        Synchronization is snapshot-based and currently manual on the CRM side: there is no CRM directory exporter, no incremental
        change feed and no reliable cursor. Absence from an incomplete snapshot is never treated as a deletion, and a non-active
        source state only marks a discrepancy for an administrator — Connect does not revoke, suspend, reactivate or transfer anything
        automatically.
      </Note>
    </div>
  );
}
