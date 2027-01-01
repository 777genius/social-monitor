import { readSourceObservationBatchWithinTransaction, type SourceObservationBatchScope,
  type SourceObservationBatchTransaction } from '@social-monitor/ingestion/adapters/persistence/prisma/prisma-source-observation-batch-reader';
import type { StagedCursorProtectorPort, StagedCursorWindow } from '@social-monitor/ingestion/ports';
import { recoverStagedProjectionContext } from './experimental-staged-projection-context';

type Transaction = SourceObservationBatchTransaction & {
  $executeRawUnsafe(query: string): Promise<number>;
  $queryRawUnsafe<T>(query: string, ...values: readonly unknown[]): Promise<T>;
};
type Client = { $transaction<T>(operation: (transaction: Transaction) => Promise<T>,
  options: { readonly isolationLevel: 'RepeatableRead' }): Promise<T> };

/** Experimental recovery only. Does not authorize or perform cursor advancement. */
export class ExperimentalStagedCursorReader {
  constructor(private readonly prisma: unknown, private readonly protector: StagedCursorProtectorPort) {}

  async read(scope: SourceObservationBatchScope): Promise<StagedCursorWindow> {
    const client = this.prisma as Partial<Client>;
    if (typeof client.$transaction !== 'function') throw new Error('Staged cursor recovery requires a transaction');
    const key: SourceObservationBatchScope = { tenantId: scope.tenantId, workspaceId: scope.workspaceId,
      sourceBindingId: scope.sourceBindingId, scanJobId: scope.scanJobId, providerKey: scope.providerKey };
    return client.$transaction(async (transaction) => {
      await transaction.$executeRawUnsafe("SET LOCAL lock_timeout = '250ms'");
      const batch = await readSourceObservationBatchWithinTransaction(transaction, key);
      await recoverStagedProjectionContext(transaction, key, batch.projectionContextDigest);
      if (batch.fetchEvidence === null || batch.cursorEnvelope === null) throw new Error('Staged cursor unavailable');
      return this.protector.open({ ...key, observedAt: batch.observedAt, payloadDigest: batch.payloadDigest,
        projectionContextDigest: batch.projectionContextDigest, fetchEvidence: batch.fetchEvidence }, batch.cursorEnvelope);
    }, { isolationLevel: 'RepeatableRead' });
  }
}
