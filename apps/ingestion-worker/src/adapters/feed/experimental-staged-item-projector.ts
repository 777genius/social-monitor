import { PrismaFeedProjectionAdapter } from '@social-monitor/feed/adapters/persistence/prisma/prisma-feed-projection.adapter';
import type { PrismaFeedClient } from '@social-monitor/feed/adapters/persistence/prisma/prisma-feed-client';
import { PrismaSourceItemRepository } from '@social-monitor/ingestion/adapters/persistence/prisma/prisma-source-item.repository';
import type { PrismaIngestionClient } from '@social-monitor/ingestion/adapters/persistence/prisma/prisma-ingestion-client';
import { readSourceObservationBatchWithinTransaction, type SourceObservationBatchScope,
  type SourceObservationBatchTransaction } from '@social-monitor/ingestion/adapters/persistence/prisma/prisma-source-observation-batch-reader';
import { SourceItem, sourceProjectionContextDigest } from '@social-monitor/ingestion/domain';
import { rehydratePersistedSourceItems } from '@social-monitor/ingestion/features/execute-scan/execute-scan-persisted-source-items';
import type { FeedProjectionSnapshots, SourceQueryMode } from '@social-monitor/ingestion/ports';
import type { IdGenerator } from '@social-monitor/shared-kernel';

type ProjectScope = SourceObservationBatchScope & { readonly externalId: string };
type Transaction = SourceObservationBatchTransaction & {
  $executeRawUnsafe(query: string): Promise<number>;
  $queryRawUnsafe<T>(query: string, ...values: readonly unknown[]): Promise<T>;
  readonly sourceObservationProjection: {
    findMany(args: { readonly where: SourceObservationBatchScope & { readonly externalId: string } }):
      Promise<readonly { readonly feedItemId: string; readonly contextDigest: string }[]>;
    create(args: { readonly data: SourceObservationBatchScope & { readonly id: string; readonly externalId: string;
      readonly sourceItemId: string; readonly feedItemId: string; readonly contextDigest: string } }): Promise<unknown>;
  };
  readonly sourceBinding: { findFirst(args: { readonly where: {
    readonly id: string; readonly tenantId: string; readonly workspaceId: string; readonly interestId: string;
    readonly status: 'ENABLED'; readonly deletedAt: null;
  } }): Promise<{ readonly id: string } | null> };
};
type Client = { $transaction<T>(operation: (transaction: Transaction) => Promise<T>,
  options: { readonly isolationLevel: 'Serializable' }): Promise<T> };

/**
 * Unwired experiment: atomically projects one verified staged post with the
 * existing adapters and records a same-transaction receipt. It does not establish
 * scan completeness, process conversations/enrichment, or authorize cursor progress.
 */
export class ExperimentalStagedItemProjector {
  constructor(private readonly prisma: unknown, private readonly ids: IdGenerator) {}

  async project(scope: ProjectScope): Promise<{ readonly status: 'projected'; readonly feedItemId: string }> {
    const client = this.prisma as Partial<Client>;
    if (typeof client.$transaction !== 'function') throw new Error('Staged projection requires a transaction');
    const key: SourceObservationBatchScope = { tenantId: scope.tenantId, workspaceId: scope.workspaceId,
      sourceBindingId: scope.sourceBindingId, scanJobId: scope.scanJobId, providerKey: scope.providerKey };
    return client.$transaction(async (transaction) => {
      // A held shared identity must not occupy this worker indefinitely. A
      // timeout aborts the transaction; callers may retry the same staged item.
      await transaction.$executeRawUnsafe("SET LOCAL lock_timeout = '250ms'");
      const batch = await readSourceObservationBatchWithinTransaction(transaction, key);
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
      if (contextDigest === undefined || batch.projectionContextDigest !== contextDigest) {
        throw new Error('Staged projection context mismatch');
      }
      const binding = await transaction.sourceBinding.findFirst({ where: {
        id: scope.sourceBindingId, tenantId: scope.tenantId, workspaceId: scope.workspaceId,
        interestId: context.interest_id, status: 'ENABLED', deletedAt: null,
      } });
      if (binding === null) throw new Error('Staged projection binding unavailable');
      const snapshots: FeedProjectionSnapshots = {
        interestQuerySnapshot: { interestId: context.interest_id, query: interestQuery },
        sourceBindingSnapshot: { sourceBindingId: scope.sourceBindingId, providerKey: scope.providerKey,
          sourceQuery: { mode: context.query_mode, query: sourceQuery } },
        workspaceScopeSnapshot: { tenantId: scope.tenantId, workspaceId: scope.workspaceId },
      };
      const observation = batch.observations.find((entry) => entry.externalId === scope.externalId);
      if (observation === undefined) throw new Error('Staged projection item unavailable');
      const receiptKey = { ...key, externalId: scope.externalId };
      const previous = await transaction.sourceObservationProjection.findMany({ where: receiptKey });
      if (previous.length > 1 || (previous.length === 1 && previous[0]!.contextDigest !== contextDigest)) {
        throw new Error('Staged projection receipt conflict');
      }
      if (previous.length === 1) return { status: 'projected', feedItemId: previous[0]!.feedItemId };
      const item = SourceItem.ingest({ ...observation, id: this.ids.generate(), tenantId: scope.tenantId,
        workspaceId: scope.workspaceId, sourceBindingId: scope.sourceBindingId,
        publishedAt: new Date(observation.publishedAt), ingestedAt: batch.observedAt });
      const source = await new PrismaSourceItemRepository(transaction as unknown as PrismaIngestionClient).saveBatch({
        tenantId: scope.tenantId, workspaceId: scope.workspaceId, providerKey: scope.providerKey, items: [item],
      });
      const persisted = rehydratePersistedSourceItems([item], source.items);
      const feed = await new PrismaFeedProjectionAdapter(transaction as unknown as PrismaFeedClient, this.ids).project({
        tenantId: scope.tenantId, workspaceId: scope.workspaceId, interestId: context.interest_id,
        sourceBindingId: scope.sourceBindingId, providerKey: scope.providerKey,
        snapshots, sourceItems: persisted,
      });
      if (feed.projectedItems.length !== 1) throw new Error('Staged projection did not return one feed item');
      await transaction.sourceObservationProjection.create({ data: { ...receiptKey, id: this.ids.generate(),
        sourceItemId: feed.projectedItems[0]!.sourceItemId, feedItemId: feed.projectedItems[0]!.feedItemId, contextDigest } });
      return { status: 'projected', feedItemId: feed.projectedItems[0]!.feedItemId };
    }, { isolationLevel: 'Serializable' });
  }
}
