import type { SourceObservationInboxEntry, StageSourceObservationsCommand, StagedFetchEvidence } from '../../../ports';
import { verifyObservationBatch } from './source-observation-batch-integrity';
import { validateStagedFetchEvidence } from '../../../features/execute-scan/staged-fetch-evidence';

export type SourceObservationBatchScope = Pick<StageSourceObservationsCommand, 'tenantId' | 'workspaceId' | 'sourceBindingId' | 'scanJobId' | 'providerKey'>;
export type SourceObservationBatchTransaction = {
  readonly sourceObservationBatch: { findMany(args: { readonly where: SourceObservationBatchScope }): Promise<readonly {
    readonly sealed: boolean; readonly itemCount: number; readonly payloadDigest: string; readonly projectionContextDigest: string | null; readonly fetchEvidence: unknown; readonly cursorEnvelope: unknown; readonly observedAt: Date;
  }[]> };
  readonly sourceObservationInbox: { findMany(args: { readonly where: SourceObservationBatchScope }): Promise<readonly {
    readonly externalId: string; readonly observedAt: Date; readonly payload: unknown;
  }[]> };
};
type Client = { $transaction<T>(operation: (transaction: SourceObservationBatchTransaction) => Promise<T>,
  options: { readonly isolationLevel: 'RepeatableRead' }): Promise<T> };

/** Reads a consistent, verified staging snapshot. Does not publish or advance a cursor. */
export class PrismaSourceObservationBatchReader {
  constructor(private readonly prisma: unknown) {}

  async read(scope: SourceObservationBatchScope): Promise<readonly SourceObservationInboxEntry[]> {
    const client = this.prisma as Partial<Client>;
    if (typeof client.$transaction !== 'function') throw new Error('Source observation reader requires a transaction');
    const key: SourceObservationBatchScope = { tenantId: scope.tenantId, workspaceId: scope.workspaceId,
      sourceBindingId: scope.sourceBindingId, scanJobId: scope.scanJobId, providerKey: scope.providerKey };
    return client.$transaction(async (transaction) => {
      const batch = await readSourceObservationBatchWithinTransaction(transaction, key);
      return batch.observations;
    }, { isolationLevel: 'RepeatableRead' });
  }
}

/** Caller owns the transaction and its tenant scope. */
export const readSourceObservationBatchWithinTransaction = async (
  transaction: SourceObservationBatchTransaction,
  scope: SourceObservationBatchScope,
): Promise<{ readonly observedAt: Date; readonly projectionContextDigest: string | null; readonly fetchEvidence: StagedFetchEvidence | null; readonly payloadDigest: string; readonly cursorEnvelope: unknown;
  readonly observations: readonly SourceObservationInboxEntry[] }> => {
  const batches = await transaction.sourceObservationBatch.findMany({ where: scope });
  if (batches.length !== 1) throw new Error('Source observation batch unavailable');
  const rows = await transaction.sourceObservationInbox.findMany({ where: scope });
  const observations = verifyObservationBatch(batches[0]!, rows);
  return { observedAt: batches[0]!.observedAt, projectionContextDigest: batches[0]!.projectionContextDigest,
    fetchEvidence: validateStagedFetchEvidence(batches[0]!.fetchEvidence ?? null, observations.length),
    payloadDigest: batches[0]!.payloadDigest, cursorEnvelope: batches[0]!.cursorEnvelope ?? null, observations };
};
