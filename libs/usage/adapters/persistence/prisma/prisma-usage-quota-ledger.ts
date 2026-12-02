import { withPrismaWriteRetry } from '@social-monitor/platform-persistence';

import type {
  ReserveUsageQuotaCommand,
  ReserveUsageQuotaResult,
  UsageQuotaLedgerPort,
} from '../../../ports';
import type { PrismaUsageClient, PrismaUsageTransactionClient } from './prisma-usage-client';

/** Owns and retries its entire transaction. */
export class PrismaUsageQuotaLedger implements UsageQuotaLedgerPort {
  constructor(private readonly prisma: PrismaUsageClient) {}

  reserve(command: ReserveUsageQuotaCommand): Promise<ReserveUsageQuotaResult> {
    return withPrismaWriteRetry(() => this.prisma.$transaction(
      (transaction) => reserveUsageQuotaInTransaction(transaction, command),
      { isolationLevel: 'Serializable' },
    ));
  }
}

/** Participates in its caller's transaction; the caller must retry the entire transaction. */
export class PrismaTransactionalUsageQuotaLedger implements UsageQuotaLedgerPort {
  constructor(private readonly transaction: PrismaUsageTransactionClient) {}

  reserve(command: ReserveUsageQuotaCommand): Promise<ReserveUsageQuotaResult> {
    return reserveUsageQuotaInTransaction(this.transaction, command);
  }
}

const reserveUsageQuotaInTransaction = async (
  prisma: PrismaUsageTransactionClient,
  command: ReserveUsageQuotaCommand,
): Promise<ReserveUsageQuotaResult> => {
  const bucketKey = quotaBucketKey(command);
  await prisma.usageQuotaBucket.deleteMany({
    where: { windowEndsAt: { lte: command.windowStartedAt } },
  });
  const existing = await prisma.usageQuotaBucket.findUnique({ where: { bucketKey } });
  const current = existing?.windowEndsAt.getTime() === command.windowEndsAt.getTime()
    ? existing.consumed : 0;
  const next = current + command.amount;
  if (next > command.limit) {
    return { allowed: false, consumed: current, remaining: Math.max(command.limit - current, 0) };
  }
  const saved = await prisma.usageQuotaBucket.upsert({
    where: { bucketKey },
    update: { windowEndsAt: command.windowEndsAt, consumed: next, limit: command.limit },
    create: {
      bucketKey, tenantId: command.tenantId, workspaceId: command.workspaceId,
      subjectKey: command.subjectKey, operation: command.operation,
      windowStartedAt: command.windowStartedAt, windowEndsAt: command.windowEndsAt,
      consumed: next, limit: command.limit,
    },
  });
  return { allowed: true, consumed: saved.consumed, remaining: Math.max(command.limit - saved.consumed, 0) };
};

const quotaBucketKey = (command: ReserveUsageQuotaCommand): string => [
  command.tenantId, command.workspaceId, command.subjectKey, command.operation,
  command.windowStartedAt.toISOString(),
].join(':');
