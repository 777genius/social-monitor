import { runWithTenantDatabaseAccess, withPrismaWriteRetry } from '@social-monitor/platform-persistence';

import type { ScanRetryDelivery } from '../../../ports';
import type { PrismaIngestionClient } from './prisma-ingestion-client';
import { failedScanCommandFromPrisma, type PrismaScanFailureQueueEntryRecord } from './prisma-ingestion-records';

export const prismaScanRetryDelivery = (params: {
  readonly prisma: Pick<PrismaIngestionClient, 'scanFailureQueueEntry' | '$queryRaw'>;
  readonly record: PrismaScanFailureQueueEntryRecord;
  readonly claimToken: string;
  readonly visibilityTimeoutSeconds: number;
  readonly settled: () => Promise<void>;
}): ScanRetryDelivery => {
  const { record, prisma } = params;
  const scoped = <T>(operation: () => Promise<T>) => runWithTenantDatabaseAccess(record, operation);
  return {
    command: {
      ...failedScanCommandFromPrisma(record),
      nextAttemptNumber: record.nextAttemptNumber ?? record.attemptNumber + 1,
    },
    renew: (now) => scoped(async () => {
      if (!Number.isFinite(now.getTime())) throw new Error('Invalid retry renewal time');
      // Lock first, then check the database clock; a lock wait cannot revive an expired claim.
      const rows = await withPrismaWriteRetry(() => prisma.$queryRaw<readonly { id: string }[]>`
        WITH owned AS MATERIALIZED (
          SELECT "id", "claimed_until" FROM public."scan_failure_queue_entries"
          WHERE "id" = ${record.id}::uuid AND "tenant_id" = ${record.tenantId}::uuid
            AND "workspace_id" = ${record.workspaceId}::uuid AND "status" = 'RETRY_ENQUEUED'
            AND "claim_token" = ${params.claimToken}::uuid FOR UPDATE
        )
        UPDATE public."scan_failure_queue_entries" AS entry
        SET "claimed_until" = clock_timestamp() + ${params.visibilityTimeoutSeconds} * INTERVAL '1 second'
        FROM owned WHERE entry."id" = owned."id" AND owned."claimed_until" > clock_timestamp()
          AND owned."claimed_until" > ${now}::timestamptz
        RETURNING entry."id"
      `);
      return rows.length === 1;
    }),
    ack: () => scoped(async () => {
      const rows = await withPrismaWriteRetry(() => prisma.$queryRaw<readonly { id: string }[]>`
        WITH owned AS MATERIALIZED (
          SELECT "id", "claimed_until" FROM public."scan_failure_queue_entries"
          WHERE "id" = ${record.id}::uuid AND "tenant_id" = ${record.tenantId}::uuid
            AND "workspace_id" = ${record.workspaceId}::uuid AND "status" = 'RETRY_ENQUEUED'
            AND "claim_token" = ${params.claimToken}::uuid FOR UPDATE
        )
        DELETE FROM public."scan_failure_queue_entries" AS entry USING owned
        WHERE entry."id" = owned."id" AND owned."claimed_until" > clock_timestamp()
        RETURNING entry."id"
      `);
      if (rows.length === 1) await params.settled();
    }),
    nack: ({ requeue }) => scoped(async () => {
      const rows = await withPrismaWriteRetry(() => prisma.$queryRaw<readonly { id: string }[]>`
        WITH owned AS MATERIALIZED (
          SELECT "id", "claimed_until" FROM public."scan_failure_queue_entries"
          WHERE "id" = ${record.id}::uuid AND "tenant_id" = ${record.tenantId}::uuid
            AND "workspace_id" = ${record.workspaceId}::uuid AND "status" = 'RETRY_ENQUEUED'
            AND "claim_token" = ${params.claimToken}::uuid FOR UPDATE
        )
        UPDATE public."scan_failure_queue_entries" AS entry
        SET "claim_token" = NULL, "claimed_until" = NULL,
          "status" = CASE WHEN ${requeue} THEN entry."status" ELSE 'DEAD_LETTERED'::"ScanFailureQueueStatus" END
        FROM owned WHERE entry."id" = owned."id" AND owned."claimed_until" > clock_timestamp()
        RETURNING entry."id"
      `);
      if (rows.length === 1) await params.settled();
    }),
  };
};
