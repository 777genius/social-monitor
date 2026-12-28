import { withPrismaWriteRetry } from '@social-monitor/platform-persistence';
import type { IdGenerator } from '@social-monitor/shared-kernel';

import type { SourceObservationInboxEntry, SourceObservationInboxPort, StageSourceObservationsCommand } from '../../../ports';
import { observationBatchDigest, stableObservationJson } from './source-observation-batch-integrity';
import { validateStagedFetchEvidence } from '../../../features/execute-scan/staged-fetch-evidence';

type InboxKey = Pick<StageSourceObservationsCommand, 'tenantId' | 'workspaceId' | 'sourceBindingId' | 'scanJobId' | 'providerKey'>;
type InboxRow = InboxKey & { readonly id: string; readonly externalId: string; readonly observedAt: Date;
  readonly payload: SourceObservationInboxEntry };
type BatchRow = InboxKey & { readonly id: string; readonly observedAt: Date; readonly itemCount: number; readonly payloadDigest: string; readonly projectionContextDigest: string | null; readonly fetchEvidence?: unknown; readonly sealed?: boolean };
type InboxTransaction = { readonly sourceObservationBatch: {
  createMany(args: { readonly data: readonly BatchRow[]; readonly skipDuplicates: true }): Promise<{ readonly count: number }>;
  findMany(args: { readonly where: InboxKey }): Promise<readonly BatchRow[]>;
  updateMany(args: { readonly where: InboxKey & { readonly sealed: false }; readonly data: { readonly sealed: true } }): Promise<{ readonly count: number }>;
}; readonly sourceObservationInbox: {
  createMany(args: { readonly data: readonly InboxRow[]; readonly skipDuplicates: true }): Promise<{ readonly count: number }>;
  findMany(args: { readonly where: InboxKey }):
    Promise<readonly { readonly externalId: string; readonly observedAt: Date; readonly payload: unknown }[]>;
} };
type InboxClient = { $transaction<T>(operation: (transaction: InboxTransaction) => Promise<T>,
  options: { readonly isolationLevel: 'ReadCommitted' }): Promise<T> };

/** Atomically persist one sanitized batch. Not a projection or cursor commit. */
export class PrismaSourceObservationInbox implements SourceObservationInboxPort {
  constructor(private readonly prisma: unknown, private readonly ids: IdGenerator) {}

  async stage(command: StageSourceObservationsCommand): Promise<void> {
    if (!command.sourceBindingId.trim() || !command.scanJobId.trim() || !command.providerKey.trim() ||
        !Number.isFinite(command.observedAt.getTime()) ||
        (command.projectionContextDigest !== undefined && !/^[0-9a-f]{64}$/.test(command.projectionContextDigest))) throw new Error('Invalid source observation scope');
    const byId = new Map<string, SourceObservationInboxEntry>();
    for (const entry of command.observations) {
      if (!entry.externalId.trim()) throw new Error('Invalid source observation identity');
      const previous = byId.get(entry.externalId);
      if (previous !== undefined && stableObservationJson(previous) !== stableObservationJson(entry)) throw new Error('Conflicting source observation replay');
      byId.set(entry.externalId, entry);
    }
    const fetchEvidence = validateStagedFetchEvidence(command.fetchEvidence ?? null, byId.size);
    const key: InboxKey = { tenantId: command.tenantId, workspaceId: command.workspaceId,
      sourceBindingId: command.sourceBindingId, scanJobId: command.scanJobId, providerKey: command.providerKey };
    const client = this.prisma as Partial<InboxClient>;
    if (typeof client.$transaction !== 'function') throw new Error('Source observation inbox requires a transaction');
    const rows: InboxRow[] = [...byId].map(([externalId, payload]) => ({ ...key, id: this.ids.generate(),
      externalId, observedAt: command.observedAt, payload }));
    const payloadDigest = observationBatchDigest([...byId.entries()]);
    const batch: BatchRow = { ...key, id: this.ids.generate(), observedAt: command.observedAt,
      itemCount: byId.size, payloadDigest, projectionContextDigest: command.projectionContextDigest ?? null,
      ...(fetchEvidence === null ? {} : { fetchEvidence }) };
    await withPrismaWriteRetry(() => client.$transaction!(async (transaction) => {
      const created = await transaction.sourceObservationBatch.createMany({ data: [batch], skipDuplicates: true });
      const batches = await transaction.sourceObservationBatch.findMany({ where: key });
      if (batches.length !== 1 || batches[0]!.itemCount !== batch.itemCount ||
          batches[0]!.payloadDigest !== batch.payloadDigest || batches[0]!.projectionContextDigest !== batch.projectionContextDigest ||
          stableObservationJson(batches[0]!.fetchEvidence ?? null) !== stableObservationJson(batch.fetchEvidence ?? null) ||
          batches[0]!.observedAt.getTime() !== batch.observedAt.getTime()) {
        throw new Error('Conflicting source observation batch replay');
      }
      if (created.count === 0 && batches[0]!.sealed !== true) throw new Error('Unsealed source observation batch');
      if (created.count === 1 && rows.length > 0) {
        await transaction.sourceObservationInbox.createMany({ data: rows, skipDuplicates: true });
      }
      const persisted = await transaction.sourceObservationInbox.findMany({ where: key });
      if (persisted.length !== byId.size || persisted.some((record) => {
        const expected = byId.get(record.externalId);
        return expected === undefined || record.observedAt.getTime() !== command.observedAt.getTime() ||
          stableObservationJson(record.payload) !== stableObservationJson(expected);
      })) throw new Error('Conflicting source observation replay');
      if (created.count === 1) {
        const sealed = await transaction.sourceObservationBatch.updateMany({ where: { ...key, sealed: false }, data: { sealed: true } });
        if (sealed.count !== 1) throw new Error('Source observation batch seal unavailable');
      }
    }, { isolationLevel: 'ReadCommitted' }));
  }
}
