import { randomUUID } from 'node:crypto';
import type { Clock } from '@social-monitor/shared-kernel';
import type { PrismaIngestionClient, PrismaScanRetryWhere } from '@social-monitor/ingestion/adapters/persistence/prisma/prisma-ingestion-client';
import type { PrismaScanFailureQueueEntryRecord } from '@social-monitor/ingestion/adapters/persistence/prisma/prisma-ingestion-records';

export const scanRetryRecordMatches = (record: PrismaScanFailureQueueEntryRecord, where: PrismaScanRetryWhere): boolean => {
  if (where.id !== undefined && (typeof where.id === 'string'
    ? record.id !== where.id : !where.id.in.includes(record.id))) return false;
  if (where.tenantId !== undefined && record.tenantId !== where.tenantId) return false;
  if (where.workspaceId !== undefined && record.workspaceId !== where.workspaceId) return false;
  if (where.status !== undefined && record.status !== where.status) return false;
  if (where.claimToken !== undefined && (record.claimToken ?? null) !== where.claimToken) return false;
  if (where.claimedUntil !== undefined && (record.claimedUntil === undefined || record.claimedUntil === null ||
      record.claimedUntil.getTime() <= where.claimedUntil.gt.getTime())) return false;
  return where.OR === undefined || where.OR.some((condition) => condition.claimedUntil === null
    ? record.claimedUntil == null
    : record.claimedUntil != null && record.claimedUntil.getTime() <= condition.claimedUntil.lte.getTime());
};

export const createScanFailureQueueFixture = (records: PrismaScanFailureQueueEntryRecord[], clock: Clock):
PrismaIngestionClient['scanFailureQueueEntry'] => ({
  create: async ({ data }) => {
    if (records.some((record) => record.id === data.id)) {
      throw Object.assign(new Error('Duplicate fixture failure command'), { code: 'P2002' });
    }
    const record = { ...data, nextAttemptNumber: data.nextAttemptNumber ?? null,
      claimToken: null, claimedUntil: null, createdAt: clock.now() };
    records.push(record);
    return record;
  },
  findMany: async (query) => records.filter((record) => scanRetryRecordMatches(record, query.where))
    .sort((left, right) => (left.createdAt.getTime() - right.createdAt.getTime()) *
      (query.orderBy.createdAt === 'asc' ? 1 : -1)).slice(0, query.take),
  updateMany: async ({ where, data }) => {
    let count = 0;
    for (let index = 0; index < records.length; index++) {
      const record = records[index]!;
      if (!scanRetryRecordMatches(record, where)) continue;
      records[index] = { ...record, ...data };
      count++;
    }
    return { count };
  },
  deleteMany: async ({ where }) => {
    let count = 0;
    for (let index = records.length - 1; index >= 0; index--) {
      if (!scanRetryRecordMatches(records[index]!, where)) continue;
      records.splice(index, 1);
      count++;
    }
    return { count };
  },
  count: async ({ where }) => records.filter((record) => scanRetryRecordMatches(record, where)).length,
});

/** In-memory ownership fixture; PostgreSQL locking is verified separately. */
export function createScanRetryClaimFixture(records: PrismaScanFailureQueueEntryRecord[], time: { now: Date }): PrismaIngestionClient['$queryRaw'] {
  const lanes = new Map<string, number>();
  return async <T>(query: TemplateStringsArray, ...values: unknown[]): Promise<T> => {
    const sql = query.join('?');
    if (sql.includes('WITH lane_service AS')) {
      const [, limit, ttl] = values as [number, number, number];
      const laneKey = (record: PrismaScanFailureQueueEntryRecord) =>
        JSON.stringify([record.tenantId.toLowerCase(), record.workspaceId.toLowerCase(), record.sourceBindingId.toLowerCase()]);
      for (const record of records.filter((entry) => entry.status === 'RETRY_ENQUEUED')) {
        const key = laneKey(record);
        lanes.set(key, Math.max(lanes.get(key) ?? Number.NEGATIVE_INFINITY,
          record.lastClaimedAt?.getTime() ?? Number.NEGATIVE_INFINITY));
      }
      const pending = records.filter((record) => record.status === 'RETRY_ENQUEUED' &&
        (record.claimedUntil == null || record.claimedUntil <= time.now))
        .sort((a, b) => (a.lastClaimedAt?.getTime() ?? Number.NEGATIVE_INFINITY) -
          (b.lastClaimedAt?.getTime() ?? Number.NEGATIVE_INFINITY) ||
          a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
      const positions = new Map<PrismaScanFailureQueueEntryRecord, number>(), counts = new Map<string, number>();
      for (const record of pending) {
        const key = laneKey(record), position = (counts.get(key) ?? 0) + 1;
        counts.set(key, position); positions.set(record, position);
      }
      const eligible = pending.sort((a, b) => positions.get(a)! - positions.get(b)! ||
        (lanes.get(laneKey(a)) ?? Number.NEGATIVE_INFINITY) -
        (lanes.get(laneKey(b)) ?? Number.NEGATIVE_INFINITY) ||
        (a.lastClaimedAt?.getTime() ?? Number.NEGATIVE_INFINITY) -
        (b.lastClaimedAt?.getTime() ?? Number.NEGATIVE_INFINITY) ||
        a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id)).slice(0, limit);
      const claimed = eligible.map((record) => {
        lanes.set(laneKey(record), time.now.getTime());
        const next = { ...record, claimToken: randomUUID(), lastClaimedAt: new Date(time.now),
          claimedUntil: new Date(time.now.getTime() + ttl * 1000) };
        records[records.indexOf(record)] = next;
        return next;
      });
      return claimed as T;
    }
    const [id, tenant, workspace, token] = values as [string, string, string, string];
    const index = records.findIndex((record) => record.id === id && record.tenantId === tenant &&
      record.workspaceId === workspace && record.claimToken === token && record.status === 'RETRY_ENQUEUED');
    if (index < 0) return [] as T;
    const record = records[index]!;
    if (sql.includes('INTERVAL')) {
      const [, , , , ttl, requestedAt] = values as [string, string, string, string, number, Date];
      const effectiveTime = Math.max(time.now.getTime(), requestedAt.getTime());
      time.now = new Date(effectiveTime);
      if (record.claimedUntil == null || record.claimedUntil.getTime() <= effectiveTime) return [] as T;
      records[index] = { ...record, claimedUntil: new Date(effectiveTime + ttl * 1000) };
    } else {
      if (record.claimedUntil == null || record.claimedUntil <= time.now) return [] as T;
      if (sql.includes('DELETE FROM')) records.splice(index, 1);
      else {
        const requeue = values[4] as boolean;
        records[index] = { ...record, claimToken: null, claimedUntil: null,
          status: requeue ? 'RETRY_ENQUEUED' : 'DEAD_LETTERED' };
      }
    }
    return [{ id }] as T;
  };
}
