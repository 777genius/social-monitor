import type { Result } from '@social-monitor/shared-kernel';
import type { ReaderSummaryJobRepositoryPort, ReaderSummaryJobQueuePort, SummaryQuotaPort } from '../../ports';

/** A requested job and its quota reservation must commit or roll back together. */
export interface ReaderSummaryRequestUnitOfWork {
  execute<TValue, TFailure>(operation: (services: {
    readonly jobs: ReaderSummaryJobRepositoryPort;
    readonly quota: SummaryQuotaPort;
    readonly queue: ReaderSummaryJobQueuePort;
  }) => Promise<Result<TValue, TFailure>>): Promise<Result<TValue, TFailure>>;
}
