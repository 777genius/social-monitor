import { sourceItemIdentityKey } from '@social-monitor/ingestion/adapters/persistence/github-trending-source-identities';
import { readSourceObservationBatchWithinTransaction, type SourceObservationBatchScope,
  type SourceObservationBatchTransaction } from '@social-monitor/ingestion/adapters/persistence/prisma/prisma-source-observation-batch-reader';
import { recoverStagedProjectionContext } from './experimental-staged-projection-context';

type Receipt = { readonly externalId: string; readonly sourceItemId: string; readonly feedItemId: string; readonly contextDigest: string };
type Transaction = SourceObservationBatchTransaction & {
  $executeRawUnsafe(query: string): Promise<number>;
  $queryRawUnsafe<T>(query: string, ...values: readonly unknown[]): Promise<T>;
  readonly sourceObservationProjection: { findMany(args: { readonly where: SourceObservationBatchScope }): Promise<readonly Receipt[]> };
  readonly sourceItem: { findMany(args: { readonly where: { readonly tenantId: string; readonly workspaceId: string;
    readonly providerKey: string; readonly id: { readonly in: readonly string[] } }; readonly select: {
      readonly id: true; readonly providerItemId: true } }): Promise<readonly { readonly id: string; readonly providerItemId: string }[]> };
  readonly feedItem: { findMany(args: { readonly where: { readonly tenantId: string; readonly workspaceId: string;
    readonly providerKey: string; readonly interestId: string; readonly status: 'VISIBLE'; readonly id: { readonly in: readonly string[] } };
    readonly select: { readonly id: true; readonly sourceItemId: true } }): Promise<readonly { readonly id: string; readonly sourceItemId: string }[]> };
};
type Client = { $transaction<T>(operation: (transaction: Transaction) => Promise<T>,
  options: { readonly isolationLevel: 'RepeatableRead' }): Promise<T> };
export type StagedProjectionProgress = { readonly state: 'pending' | 'items_referenced' | 'empty_unproven';
  readonly total: number; readonly referenced: number;
  readonly fetchEvidenceState: 'missing' | 'absent' | 'invalid' | 'reported'; readonly conversationUnitCount: number | null;
  readonly fetchAssessment: 'reported_incomplete' | 'unproven' };

/** A point-in-time reference check only: never proof of complete fetch or cursor safety. */
export class ExperimentalStagedProjectionProgress {
  constructor(private readonly prisma: unknown) {}

  async check(scope: SourceObservationBatchScope): Promise<StagedProjectionProgress> {
    const client = this.prisma as Partial<Client>;
    if (typeof client.$transaction !== 'function') throw new Error('Staged progress requires a transaction');
    const key: SourceObservationBatchScope = { tenantId: scope.tenantId, workspaceId: scope.workspaceId,
      sourceBindingId: scope.sourceBindingId, scanJobId: scope.scanJobId, providerKey: scope.providerKey };
    return client.$transaction(async (transaction) => {
      await transaction.$executeRawUnsafe("SET LOCAL lock_timeout = '250ms'");
      const batch = await readSourceObservationBatchWithinTransaction(transaction, key);
      const context = await recoverStagedProjectionContext(transaction, key, batch.projectionContextDigest);
      const observations = new Set(batch.observations.map((item) => item.externalId));
      const reported = batch.fetchEvidence?.telemetryState === 'reported' ? batch.fetchEvidence.telemetry : undefined;
      const evidence: Pick<StagedProjectionProgress, 'fetchEvidenceState' | 'conversationUnitCount' | 'fetchAssessment'> = {
        fetchEvidenceState: batch.fetchEvidence?.telemetryState ?? 'missing',
        conversationUnitCount: batch.fetchEvidence?.conversationUnitCount ?? null,
        fetchAssessment: reported !== undefined && (reported.collectionComplete === false || reported.contentComplete === false ||
          reported.backfillPending === true || reported.paginationStopReason === 'partial_retryable_failure')
          ? 'reported_incomplete' as const : 'unproven' as const };
      const receipts = await transaction.sourceObservationProjection.findMany({ where: key });
      const seen = new Set<string>();
      for (const receipt of receipts) {
        if (!observations.has(receipt.externalId) || seen.has(receipt.externalId) || receipt.contextDigest !== context.contextDigest) {
          throw new Error('Staged projection receipt mismatch');
        }
        seen.add(receipt.externalId);
      }
      if (observations.size === 0) return { state: 'empty_unproven', total: 0, referenced: 0, ...evidence };
      if (receipts.length === 0) return { state: 'pending', total: observations.size, referenced: 0, ...evidence };
      const sources = await transaction.sourceItem.findMany({ where: { tenantId: scope.tenantId, workspaceId: scope.workspaceId,
        providerKey: scope.providerKey, id: { in: receipts.map((item) => item.sourceItemId) } }, select: { id: true, providerItemId: true } });
      const feed = await transaction.feedItem.findMany({ where: { tenantId: scope.tenantId, workspaceId: scope.workspaceId,
        providerKey: scope.providerKey, interestId: context.interestId, status: 'VISIBLE',
        id: { in: receipts.map((item) => item.feedItemId) } }, select: { id: true, sourceItemId: true } });
      const sourcesById = new Map(sources.map((item) => [item.id, item]));
      const feedById = new Map(feed.map((item) => [item.id, item]));
      let referenced = 0;
      for (const receipt of receipts) {
        const source = sourcesById.get(receipt.sourceItemId), item = feedById.get(receipt.feedItemId);
        if (source === undefined || item === undefined || item.sourceItemId !== source.id ||
            sourceItemIdentityKey(scope.providerKey, source.providerItemId) !== sourceItemIdentityKey(scope.providerKey, receipt.externalId)) {
          throw new Error('Staged projection reference mismatch');
        }
        referenced += 1;
      }
      return { state: referenced === observations.size ? 'items_referenced' : 'pending', total: observations.size, referenced, ...evidence };
    }, { isolationLevel: 'RepeatableRead' });
  }
}
