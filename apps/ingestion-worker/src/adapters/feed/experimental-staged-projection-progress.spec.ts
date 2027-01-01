import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import { sourceProjectionContextDigest } from '@social-monitor/ingestion/domain';
import { observationBatchDigest } from '@social-monitor/ingestion/adapters/persistence/prisma/source-observation-batch-integrity';
import { ExperimentalStagedProjectionProgress } from './experimental-staged-projection-progress';

it('does not treat an empty staged response as evidence of a complete provider fetch', async () => {
  const scope = { tenantId: tenantId('tenant'), workspaceId: workspaceId('workspace'), sourceBindingId: 'binding',
    scanJobId: 'job', providerKey: 'fixture' };
  const digest = sourceProjectionContextDigest({ ...scope, interestId: 'interest', interestQuery: 'synthetic',
    sourceQueryMode: 'search', sourceQuery: 'synthetic' })!;
  const transaction = {
    $executeRawUnsafe: async () => 0,
    $queryRawUnsafe: async () => [{ interest_id: 'interest', query_mode: 'search', source_query: 'synthetic', interest_query_snapshot: null }],
    sourceObservationBatch: { findMany: async () => [{ sealed: true, itemCount: 0, payloadDigest: observationBatchDigest([]),
      projectionContextDigest: digest, observedAt: new Date('2026-12-01T00:00:00Z') }] },
    sourceObservationInbox: { findMany: async () => [] },
    sourceObservationProjection: { findMany: async () => [] },
  };
  const prisma = { $transaction: async (operation: (value: typeof transaction) => Promise<unknown>) => operation(transaction) };
  await expect(new ExperimentalStagedProjectionProgress(prisma).check(scope)).resolves
    .toEqual({ state: 'empty_unproven', total: 0, referenced: 0, fetchEvidenceState: 'missing', conversationUnitCount: null, fetchAssessment: 'unproven' });
});
