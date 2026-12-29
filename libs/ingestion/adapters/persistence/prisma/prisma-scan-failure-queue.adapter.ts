import type { MetricsRecorderPort } from '@social-monitor/platform-metrics';
import {
  runWithSystemDatabaseAccess,
  withPrismaWriteRetry,
} from '@social-monitor/platform-persistence';
import { tenantId, workspaceId, type IdGenerator, type TenantId, type WorkspaceId } from '@social-monitor/shared-kernel';

import {
  assertValidScanRetryClaim,
  type ScanRetryDelivery,
  type FailedScanCommand,
  type RetryScanCommand,
  type ScanFailureInspectionPort,
  type ScanFailureQueuePort,
  type ScanRetryQueuePort,
} from '../../../ports';
import type { PrismaIngestionClient } from './prisma-ingestion-client';
import { failedScanCommandFromPrisma, type PrismaScanFailureQueueEntryRecord } from './prisma-ingestion-records';
import { prismaScanRetryDelivery } from './prisma-scan-retry-delivery';
import { scanFailureEntryKey } from '../scan-failure-entry-key';

export class PrismaScanFailureQueueAdapter implements ScanFailureQueuePort, ScanFailureInspectionPort, ScanRetryQueuePort {
  constructor(
    private readonly prisma: Pick<PrismaIngestionClient, 'scanFailureQueueEntry' | '$queryRaw'>,
    private readonly metrics: MetricsRecorderPort,
    // Retained for existing composition roots; each token is generated atomically by PostgreSQL.
    ids: IdGenerator,
  ) { void ids; }

  async enqueueRetry(command: RetryScanCommand): Promise<void> {
    await this.persist(command, 'RETRY_ENQUEUED', command.nextAttemptNumber);
    await this.recordBacklogMetric(command.tenantId, command.workspaceId, 'scan-retry', 'RETRY_ENQUEUED');
  }

  async deadLetter(command: FailedScanCommand): Promise<void> {
    await this.persist(command, 'DEAD_LETTERED', null);
    await this.recordBacklogMetric(command.tenantId, command.workspaceId, 'scan-dlq', 'DEAD_LETTERED');
  }

  async listDeadLetters(
    params: Parameters<ScanFailureInspectionPort['listDeadLetters']>[0],
  ): Promise<readonly FailedScanCommand[]> {
    const records = await this.prisma.scanFailureQueueEntry.findMany({
      where: {
        tenantId: params.tenantId,
        workspaceId: params.workspaceId,
        status: 'DEAD_LETTERED',
      },
      orderBy: { createdAt: 'desc' },
      take: params.limit,
    });

    return records.map((record) => failedScanCommandFromPrisma(record));
  }

  async claimRetries(params: Parameters<ScanRetryQueuePort['claimRetries']>[0]): Promise<readonly ScanRetryDelivery[]> {
    assertValidScanRetryClaim(params);
    return runWithSystemDatabaseAccess(
      'cross-tenant scan retry queue claim',
      async () => {
        type Claimed = PrismaScanFailureQueueEntryRecord & { readonly claimToken: string };
        const records = await withPrismaWriteRetry(() => this.prisma.$queryRaw<readonly Claimed[]>`
          WITH lane_order AS MATERIALIZED (
            SELECT lane."tenant_id", lane."workspace_id", lane."source_binding_id", lane."last_served"
            FROM public."scan_retry_lane_service" AS lane
            WHERE EXISTS (SELECT 1 FROM public."scan_failure_queue_entries" AS q
              WHERE q."tenant_id"=lane."tenant_id" AND q."workspace_id"=lane."workspace_id"
                AND q."source_binding_id"=lane."source_binding_id" AND q."status"='RETRY_ENQUEUED'
                AND (q."claimed_until" IS NULL OR q."claimed_until" <= clock_timestamp()))
            ORDER BY lane."last_served" ASC NULLS FIRST,
              (SELECT MIN(q."created_at") FROM public."scan_failure_queue_entries" AS q
                WHERE q."tenant_id"=lane."tenant_id" AND q."workspace_id"=lane."workspace_id"
                  AND q."source_binding_id"=lane."source_binding_id" AND q."status"='RETRY_ENQUEUED'
                  AND (q."claimed_until" IS NULL OR q."claimed_until" <= clock_timestamp())),
              lane."tenant_id", lane."workspace_id", lane."source_binding_id"
          ), lane_service AS MATERIALIZED (
            SELECT locked."tenant_id", locked."workspace_id", locked."source_binding_id", locked."last_served"
            FROM lane_order AS candidate
            -- A lane with only locked entries is not eligible: otherwise it
            -- can consume the batch limit and hide an unrelated ready source.
            CROSS JOIN LATERAL (
              SELECT q."id" FROM public."scan_failure_queue_entries" AS q
              WHERE q."tenant_id"=candidate."tenant_id" AND q."workspace_id"=candidate."workspace_id"
                AND q."source_binding_id"=candidate."source_binding_id" AND q."status"='RETRY_ENQUEUED'
                AND (q."claimed_until" IS NULL OR q."claimed_until" <= clock_timestamp())
              ORDER BY q."last_claimed_at" ASC NULLS FIRST, q."created_at", q."id"
              LIMIT 1 FOR UPDATE OF q SKIP LOCKED
            ) AS ready
            CROSS JOIN LATERAL (
              SELECT lane.* FROM public."scan_retry_lane_service" AS lane
              WHERE lane."tenant_id"=candidate."tenant_id" AND lane."workspace_id"=candidate."workspace_id"
                AND lane."source_binding_id"=candidate."source_binding_id"
              FOR UPDATE OF lane SKIP LOCKED
            ) AS locked
            LIMIT ${params.limit}
          ), lane_pending AS MATERIALIZED (
            SELECT "id", ROW_NUMBER() OVER (PARTITION BY "tenant_id", "workspace_id", "source_binding_id"
              ORDER BY "last_claimed_at" ASC NULLS FIRST, "created_at", "id") AS "lane_position"
            FROM public."scan_failure_queue_entries" WHERE "status" = 'RETRY_ENQUEUED'
              AND ("claimed_until" IS NULL OR "claimed_until" <= clock_timestamp())
          ), eligible AS (
            SELECT entry."id" FROM public."scan_failure_queue_entries" AS entry
            JOIN lane_service AS lane ON lane."tenant_id" = entry."tenant_id"
              AND lane."workspace_id" = entry."workspace_id" AND lane."source_binding_id" = entry."source_binding_id"
            JOIN lane_pending AS pending ON pending."id" = entry."id"
            WHERE entry."status" = 'RETRY_ENQUEUED'
              AND (entry."claimed_until" IS NULL OR entry."claimed_until" <= clock_timestamp())
            -- A source with many old retries must not take every claim ahead
            -- of another binding that has not yet had its turn.
            ORDER BY pending."lane_position", lane."last_served" ASC NULLS FIRST, entry."last_claimed_at" ASC NULLS FIRST,
              entry."created_at", entry."id"
            LIMIT ${params.limit}
            FOR UPDATE OF entry SKIP LOCKED
          )
          UPDATE public."scan_failure_queue_entries" AS entry
          SET "claim_token" = gen_random_uuid(),
              "claimed_until" = clock_timestamp() + ${params.visibilityTimeoutSeconds} * INTERVAL '1 second',
              "last_claimed_at" = clock_timestamp()
          FROM eligible WHERE entry."id" = eligible."id"
          RETURNING entry."id", entry."tenant_id" AS "tenantId", entry."workspace_id" AS "workspaceId",
            entry."scan_job_id" AS "scanJobId", entry."interest_id" AS "interestId",
            entry."source_binding_id" AS "sourceBindingId", entry."scan_policy_id" AS "scanPolicyId",
            entry."provider_key" AS "providerKey", entry."source_query" AS "sourceQuery",
            entry."correlation_id" AS "correlationId", entry."causation_id" AS "causationId",
            entry."attempt_number" AS "attemptNumber", entry."retry_budget" AS "retryBudget",
            entry."next_attempt_number" AS "nextAttemptNumber", entry."failure_reason" AS "failureReason",
            entry."status", entry."claim_token" AS "claimToken", entry."claimed_until" AS "claimedUntil",
            entry."created_at" AS "createdAt"
        `);
        const deliveries: ScanRetryDelivery[] = [];
        for (const record of [...records].sort((left, right) =>
          left.createdAt.getTime() - right.createdAt.getTime() || left.id.localeCompare(right.id))) {
          try {
            deliveries.push(prismaScanRetryDelivery({
              prisma: this.prisma, record, claimToken: record.claimToken,
              visibilityTimeoutSeconds: params.visibilityTimeoutSeconds,
              settled: () => this.recordBacklogMetric(
                tenantId(record.tenantId), workspaceId(record.workspaceId), 'scan-retry', 'RETRY_ENQUEUED'),
            }));
          } catch {
            // Keep a malformed entry claimed until expiry; do not expose its payload or drop healthy siblings.
            this.metrics.incrementCounter({ name: 'scan_retry_claim_decode_failures_total',
              labels: { queue: 'scan-retry' } });
          }
        }
        return deliveries;
      },
    );
  }

  private async persist(
    command: FailedScanCommand,
    status: 'RETRY_ENQUEUED' | 'DEAD_LETTERED',
    nextAttemptNumber: number | null,
  ): Promise<void> {
    const id = scanFailureEntryKey(command, status, nextAttemptNumber);

    try {
      await withPrismaWriteRetry(() => this.prisma.scanFailureQueueEntry.create({
        data: {
          id,
          tenantId: command.tenantId,
          workspaceId: command.workspaceId,
          scanJobId: command.scanJobId,
          interestId: command.interestId,
          sourceBindingId: command.sourceBindingId,
          scanPolicyId: command.scanPolicyId,
          providerKey: command.providerKey,
          sourceQuery: command.sourceQuery,
          correlationId: command.correlationId,
          causationId: command.causationId,
          attemptNumber: command.attemptNumber,
          retryBudget: command.retryBudget,
          nextAttemptNumber,
          failureReason: command.failureReason,
          status,
        },
      }));
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002') return;
      throw error;
    }

    this.metrics.incrementCounter({
      name: 'scan_failure_queue_events_total',
      labels: {
        queue: queueNameForStatus(status),
        status: status === 'DEAD_LETTERED' ? 'dead_lettered' : 'retry_enqueued',
      },
    });
  }

  private async recordBacklogMetric(
    tenantId: TenantId,
    workspaceId: WorkspaceId,
    queue: 'scan-retry' | 'scan-dlq',
    status: 'RETRY_ENQUEUED' | 'DEAD_LETTERED',
  ): Promise<void> {
    const backlog = await this.prisma.scanFailureQueueEntry.count({
      where: {
        tenantId,
        workspaceId,
        status,
      },
    });

    this.metrics.recordGauge({
      name: 'scan_failure_queue_backlog',
      value: backlog,
      labels: { queue },
    });
  }
}

const queueNameForStatus = (status: 'RETRY_ENQUEUED' | 'DEAD_LETTERED'): 'scan-retry' | 'scan-dlq' =>
  status === 'DEAD_LETTERED' ? 'scan-dlq' : 'scan-retry';
