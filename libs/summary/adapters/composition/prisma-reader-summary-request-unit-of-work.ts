import { withPrismaWriteRetry, createPrismaPgRuntimeConnection, type PostgresRuntimePoolConfig, type PrismaPgRuntimeClientConstructor, type PrismaPgRuntimeConnectionLease } from '@social-monitor/platform-persistence';
import { loadPrismaRuntimeClient } from '@social-monitor/platform-persistence/prisma-runtime-client';
import { err, type Clock, type Result } from '@social-monitor/shared-kernel';
import { PrismaTransactionalUsageQuotaLedger } from '@social-monitor/usage/adapters/persistence/prisma/prisma-usage-quota-ledger';
import type { PrismaUsageTransactionClient } from '@social-monitor/usage/adapters/persistence/prisma/prisma-usage-client';
import { ReserveUsageQuotaUseCase } from '@social-monitor/usage/features/reserve-usage-quota/reserve-usage-quota.use-case';
import type { ReaderSummaryJobRepositoryPort, ReaderSummaryJobQueuePort, SummaryQuotaPort } from '../../ports';
import type { ReaderSummaryRequestUnitOfWork } from '../../application/contracts/reader-summary-request-unit-of-work';
import { UsageSummaryQuotaAdapter } from '../quota/usage-summary-quota.adapter';
import type { PrismaSummaryClient } from '../persistence/prisma/prisma-summary-client';
import { PrismaReaderSummaryCommandOutbox, type PrismaReaderSummaryCommandClient } from '../persistence/prisma/prisma-reader-summary-command-outbox';
import { PrismaTransactionalReaderSummaryJobRepository } from '../persistence/prisma/prisma-reader-summary-job.repository';

type Transaction = PrismaSummaryClient & PrismaUsageTransactionClient & PrismaReaderSummaryCommandClient;
export interface ReaderSummaryRequestTransactionConnection {
  $transaction<T>(operation: (transaction: Transaction) => Promise<T>, options: {readonly isolationLevel:'Serializable'}): Promise<T>;
  $disconnect(): Promise<void>;
}
/** The transaction callback must contain no external queue or model calls. */
export class PrismaReaderSummaryRequestUnitOfWork implements ReaderSummaryRequestUnitOfWork {
  private constructor(private readonly lease: PrismaPgRuntimeConnectionLease<ReaderSummaryRequestTransactionConnection>, private readonly clock: Clock, private readonly quotaPerHour: number, private readonly maxPending: number) {}
  static create(config: PostgresRuntimePoolConfig, clock: Clock, quotaPerHour: number, maxPending = 1000): Promise<PrismaReaderSummaryRequestUnitOfWork> {
    const Client = loadPrismaRuntimeClient<PrismaPgRuntimeClientConstructor<ReaderSummaryRequestTransactionConnection>>();
    return createPrismaPgRuntimeConnection(config, Client, lease => new PrismaReaderSummaryRequestUnitOfWork(lease, clock, quotaPerHour, maxPending));
  }
  close(): Promise<void> { return this.lease.close(); }
  onApplicationShutdown(): Promise<void> { return this.close(); }
  async execute<TValue,TFailure>(operation: (services: {readonly jobs: ReaderSummaryJobRepositoryPort; readonly quota: SummaryQuotaPort; readonly queue: ReaderSummaryJobQueuePort}) => Promise<Result<TValue,TFailure>>): Promise<Result<TValue,TFailure>> {
    const rollback = new Error('reader summary request rejected');
    let rejected: Result<TValue,TFailure> | undefined;
    try {
      return await withPrismaWriteRetry(() => this.lease.client.$transaction(async (transaction) => {
        const result = await operation({
          jobs: new PrismaTransactionalReaderSummaryJobRepository(transaction),
          queue: new PrismaReaderSummaryCommandOutbox(transaction, this.maxPending),
          quota: new UsageSummaryQuotaAdapter(new ReserveUsageQuotaUseCase(new PrismaTransactionalUsageQuotaLedger(transaction), this.clock), {quotaPerHour:this.quotaPerHour}),
        });
        if (!result.ok) { rejected = err(result.error); throw rollback; }
        return result;
      }, {isolationLevel:'Serializable'}));
    } catch (error) {
      if (error === rollback && rejected !== undefined) return rejected;
      throw error;
    }
  }
}
