// Archived d5e94b4264112583235b42fe2fd9fa1450b2af50 repository implementation.
// Source blob 1d7b8e8fd4f7887ac3fb9a05a00f211c38fc05be; imports relocated only.
// Exercises the actual old writer with the current generated Prisma transport.
// This is not qualification of the complete old deployment image.
import { withPrismaWriteRetry } from '@social-monitor/platform-persistence';
import type { ScanAttempt } from '@social-monitor/ingestion/domain';
import type { FindScanAttemptQuery, ScanAttemptRepositoryPort } from '@social-monitor/ingestion/ports';
import type { PrismaIngestionClient } from '@social-monitor/ingestion/adapters/persistence/prisma/prisma-ingestion-client';
import { scanAttemptFromPrisma, scanAttemptStatusToPrisma } from '@social-monitor/ingestion/adapters/persistence/prisma/prisma-ingestion-records';

export class PrismaScanAttemptRepository implements ScanAttemptRepositoryPort {
  constructor(private readonly prisma: PrismaIngestionClient) {}

  async save(attempt: ScanAttempt): Promise<void> {
    const snapshot = attempt.toSnapshot();
    const status = scanAttemptStatusToPrisma(snapshot.status);

    await withPrismaWriteRetry(() => this.prisma.scanAttempt.upsert({
      where: { scanJobId: snapshot.scanJobId },
      update: {
        status,
        attemptNumber: snapshot.attemptNumber,
        startedAt: snapshot.startedAt,
        finishedAt: snapshot.finishedAt ?? null,
        fetched: snapshot.fetched,
        inserted: snapshot.inserted,
        skippedDuplicates: snapshot.skippedDuplicates,
        projected: snapshot.projected,
        failureReason: snapshot.failureReason ?? null,
        terminalFailure: snapshot.terminalFailure ?? false,
      },
      create: {
        scanJobId: snapshot.scanJobId,
        tenantId: snapshot.tenantId,
        workspaceId: snapshot.workspaceId,
        sourceBindingId: snapshot.sourceBindingId,
        attemptNumber: snapshot.attemptNumber,
        status,
        startedAt: snapshot.startedAt,
        finishedAt: snapshot.finishedAt ?? null,
        fetched: snapshot.fetched,
        inserted: snapshot.inserted,
        skippedDuplicates: snapshot.skippedDuplicates,
        projected: snapshot.projected,
        failureReason: snapshot.failureReason ?? null,
        terminalFailure: snapshot.terminalFailure ?? false,
      },
    }));
  }

  async findByScanJob(query: FindScanAttemptQuery): Promise<ScanAttempt | null> {
    const record = await this.prisma.scanAttempt.findFirst({
      where: {
        tenantId: query.tenantId,
        workspaceId: query.workspaceId,
        scanJobId: query.scanJobId,
      },
    });

    return record === null ? null : scanAttemptFromPrisma(record);
  }
}
