import { sourceProjectionContextDigest } from '@social-monitor/ingestion/domain';
import type { SourceObservationBatchScope } from '@social-monitor/ingestion/adapters/persistence/prisma/prisma-source-observation-batch-reader';
import type { FeedProjectionSnapshots, SourceQueryMode } from '@social-monitor/ingestion/ports';

type QueryTransaction = { $queryRawUnsafe<T>(query: string, ...values: readonly unknown[]): Promise<T> };

/** Caller owns the transaction; the database holds authority and outbox locks. */
export const recoverStagedProjectionContext = async (transaction: QueryTransaction, scope: SourceObservationBatchScope,
  expectedDigest: string | null): Promise<{ readonly interestId: string; readonly contextDigest: string;
    readonly snapshots: FeedProjectionSnapshots }> => {
  const recovered = await transaction.$queryRawUnsafe<readonly {
    readonly interest_id: string; readonly query_mode: SourceQueryMode; readonly source_query: string;
    readonly interest_query_snapshot: string | null;
  }[]>('SELECT * FROM public.source_projection_recover_context($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::text)',
  scope.tenantId, scope.workspaceId, scope.sourceBindingId, scope.scanJobId, scope.providerKey);
  if (recovered.length !== 1) throw new Error('Staged projection context unavailable');
  const context = recovered[0]!;
  const sourceQuery = context.source_query.trim();
  const interestQuery = context.interest_query_snapshot ?? sourceQuery;
  const contextDigest = sourceProjectionContextDigest({ tenantId: scope.tenantId, workspaceId: scope.workspaceId,
    sourceBindingId: scope.sourceBindingId, providerKey: scope.providerKey, interestId: context.interest_id,
    interestQuery, sourceQueryMode: context.query_mode, sourceQuery });
  if (contextDigest === undefined || expectedDigest !== contextDigest) throw new Error('Staged projection context mismatch');
  return { interestId: context.interest_id, contextDigest, snapshots: {
    interestQuerySnapshot: { interestId: context.interest_id, query: interestQuery },
    sourceBindingSnapshot: { sourceBindingId: scope.sourceBindingId, providerKey: scope.providerKey,
      sourceQuery: { mode: context.query_mode, query: sourceQuery } },
    workspaceScopeSnapshot: { tenantId: scope.tenantId, workspaceId: scope.workspaceId },
  } };
};
