import { withPrismaWriteRetry } from '@social-monitor/platform-persistence';
import type { IdGenerator } from '@social-monitor/shared-kernel';

import type { SourceObservationInboxEntry, SourceObservationInboxPort, StageSourceObservationsCommand } from '../../../ports';

type InboxKey = Pick<StageSourceObservationsCommand, 'tenantId' | 'workspaceId' | 'sourceBindingId' | 'scanJobId' | 'providerKey'>;
type InboxRow = InboxKey & { readonly id: string; readonly externalId: string; readonly observedAt: Date;
  readonly payload: SourceObservationInboxEntry };
type InboxTransaction = { readonly sourceObservationInbox: {
  createMany(args: { readonly data: readonly InboxRow[]; readonly skipDuplicates: true }): Promise<{ readonly count: number }>;
  findMany(args: { readonly where: InboxKey & { readonly externalId: { readonly in: readonly string[] } } }):
    Promise<readonly { readonly externalId: string; readonly observedAt: Date; readonly payload: unknown }[]>;
} };
type InboxClient = { $transaction<T>(operation: (transaction: InboxTransaction) => Promise<T>,
  options: { readonly isolationLevel: 'Serializable' }): Promise<T> };

/** Append sanitized observations atomically. Not a projection or cursor commit. */
export class PrismaSourceObservationInbox implements SourceObservationInboxPort {
  constructor(private readonly prisma: unknown, private readonly ids: IdGenerator) {}

  async stage(command: StageSourceObservationsCommand): Promise<void> {
    if (!command.sourceBindingId.trim() || !command.scanJobId.trim() || !command.providerKey.trim() ||
        !Number.isFinite(command.observedAt.getTime())) throw new Error('Invalid source observation scope');
    const byId = new Map<string, SourceObservationInboxEntry>();
    for (const entry of command.observations) {
      if (!entry.externalId.trim()) throw new Error('Invalid source observation identity');
      const previous = byId.get(entry.externalId);
      if (previous !== undefined && stableJson(previous) !== stableJson(entry)) throw new Error('Conflicting source observation replay');
      byId.set(entry.externalId, entry);
    }
    if (byId.size === 0) return;
    const key: InboxKey = { tenantId: command.tenantId, workspaceId: command.workspaceId,
      sourceBindingId: command.sourceBindingId, scanJobId: command.scanJobId, providerKey: command.providerKey };
    const client = this.prisma as Partial<InboxClient>;
    if (typeof client.$transaction !== 'function') throw new Error('Source observation inbox requires a transaction');
    const rows: InboxRow[] = [...byId].map(([externalId, payload]) => ({ ...key, id: this.ids.generate(),
      externalId, observedAt: command.observedAt, payload }));
    await withPrismaWriteRetry(() => client.$transaction!(async (transaction) => {
      await transaction.sourceObservationInbox.createMany({ data: rows, skipDuplicates: true });
      const persisted = await transaction.sourceObservationInbox.findMany({ where: { ...key,
        externalId: { in: [...byId.keys()] } } });
      if (persisted.length !== byId.size || persisted.some((record) => {
        const expected = byId.get(record.externalId);
        return expected === undefined || record.observedAt.getTime() !== command.observedAt.getTime() ||
          stableJson(record.payload) !== stableJson(expected);
      })) throw new Error('Conflicting source observation replay');
    }, { isolationLevel: 'Serializable' }));
  }
}

const stableJson = (value: unknown): string => JSON.stringify(canonical(value));
const canonical = (value: unknown): unknown => {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, nested]) => [key, canonical(nested)]));
  }
  throw new Error('Invalid source observation payload');
};
