import type { Clock, IdGenerator } from '@social-monitor/shared-kernel';
import type { ReaderSummaryRequestUnitOfWork } from '../../application/contracts/reader-summary-request-unit-of-work';
import type { RequestReaderSummaryCommand } from '../../features/request-reader-summary/request-reader-summary.command';
import { RequestReaderSummaryUseCase, type ReaderSummarySelectionStrategyResolver } from '../../features/request-reader-summary/request-reader-summary.use-case';

/** Composition for durable Prisma + command-outbox runtime only. */
export class TransactionalReaderSummaryRequest {
  constructor(
    private readonly unitOfWork: ReaderSummaryRequestUnitOfWork & {close(): Promise<void>},
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
    private readonly strategy: ReaderSummarySelectionStrategyResolver,
  ) {}
  onApplicationShutdown(): Promise<void> { return this.unitOfWork.close(); }
  execute(command: RequestReaderSummaryCommand) {
    return this.unitOfWork.execute(services => new RequestReaderSummaryUseCase(
      services.jobs, services.queue, services.quota, this.ids, this.clock, this.strategy,
    ).execute(command));
  }
}
