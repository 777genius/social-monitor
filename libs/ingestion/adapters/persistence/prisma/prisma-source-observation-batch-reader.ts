import type { SourceObservationInboxEntry, StageSourceObservationsCommand } from '../../../ports';
import { verifyObservationBatch } from './source-observation-batch-integrity';

type Scope = Pick<StageSourceObservationsCommand, 'tenantId' | 'workspaceId' | 'sourceBindingId' | 'scanJobId' | 'providerKey'>;
type Transaction = {
  readonly sourceObservationBatch: { findMany(args: { readonly where: Scope }): Promise<readonly {
    readonly sealed: boolean; readonly itemCount: number; readonly payloadDigest: string; readonly observedAt: Date;
  }[]> };
  readonly sourceObservationInbox: { findMany(args: { readonly where: Scope }): Promise<readonly {
    readonly externalId: string; readonly observedAt: Date; readonly payload: unknown;
  }[]> };
};
type Client = { $transaction<T>(operation: (transaction: Transaction) => Promise<T>,
  options: { readonly isolationLevel: 'RepeatableRead' }): Promise<T> };

/** Reads a consistent, verified staging snapshot. Does not publish or advance a cursor. */
export class PrismaSourceObservationBatchReader {
  constructor(private readonly prisma: unknown) {}

  async read(scope: Scope): Promise<readonly SourceObservationInboxEntry[]> {
    const client = this.prisma as Partial<Client>;
    if (typeof client.$transaction !== 'function') throw new Error('Source observation reader requires a transaction');
    const key: Scope = { tenantId: scope.tenantId, workspaceId: scope.workspaceId,
      sourceBindingId: scope.sourceBindingId, scanJobId: scope.scanJobId, providerKey: scope.providerKey };
    return client.$transaction(async (transaction) => {
      const batches = await transaction.sourceObservationBatch.findMany({ where: key });
      if (batches.length !== 1) throw new Error('Source observation batch unavailable');
      const rows = await transaction.sourceObservationInbox.findMany({ where: key });
      return verifyObservationBatch(batches[0]!, rows);
    }, { isolationLevel: 'RepeatableRead' });
  }
}
