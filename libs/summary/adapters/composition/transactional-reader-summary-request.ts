import { DomainError, FixedClock, err, type Clock, type IdGenerator, type Result } from '@social-monitor/shared-kernel';
import type { ReaderSummaryRequestUnitOfWork } from '../../application/contracts/reader-summary-request-unit-of-work';
import type { RequestReaderSummaryCommand } from '../../features/request-reader-summary/request-reader-summary.command';
import type { RequestReaderSummaryResult } from '../../features/request-reader-summary/request-reader-summary.result';
import { RequestReaderSummaryUseCase, type ReaderSummarySelectionStrategyResolver } from '../../features/request-reader-summary/request-reader-summary.use-case';
import { isReaderSummaryIdempotencyConflict } from '../persistence/prisma/reader-summary-idempotency-conflict';

/** Composition for durable Prisma + command-outbox runtime only. */
export class TransactionalReaderSummaryRequest {
  constructor(
    private readonly unitOfWork: ReaderSummaryRequestUnitOfWork & { close(): Promise<void> },
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
    private readonly strategy: ReaderSummarySelectionStrategyResolver,
  ) {}

  onApplicationShutdown(): Promise<void> { return this.unitOfWork.close(); }

  async execute(command: RequestReaderSummaryCommand): Promise<Result<RequestReaderSummaryResult, DomainError | Error>> {
    // This opt-in path may redeliver after a lost broker acknowledgement.
    // Freeze the selected strategy for the request and its reconciliation.
    const strategy = this.strategy.resolve({
      tenantId: command.tenantId,
      workspaceId: command.workspaceId,
      interestId: command.scope.type === 'interest' ? command.scope.interestId : undefined,
    });
    // A transaction retry must not move an implicit period across midnight.
    const requestClock = new FixedClock(this.clock.now());
    const execute = () => this.unitOfWork.execute(async services => {
      if (strategy !== 'jev_primary_v3') {
        const existing = await services.jobs.findByIdempotencyKey({
          tenantId: command.tenantId, workspaceId: command.workspaceId,
          idempotencyKey: command.idempotencyKey.trim(),
        });
        if (existing === null) return err(new DomainError('operation.conflict',
          'Transactional reader summaries require the V3 execution fence'));
        // Serializable preserves this row for the use case's exact request
        // comparison. The frozen non-V3 strategy also prevents recovery jobs.
      }
      return new RequestReaderSummaryUseCase(
        services.jobs, services.queue, services.quota, this.ids, requestClock,
        { resolve: () => strategy },
      ).execute(command);
    });
    try {
      return await execute();
    } catch (error) {
      if (!isReaderSummaryIdempotencyConflict(error)) throw error;
    }
    // P2002 rolled the first transaction back. A fresh transaction can now see
    // the winner and applies the existing exact scope/period/user comparison.
    // A hidden key in another workspace remains a generic conflict.
    try {
      return await execute();
    } catch (error) {
      if (!isReaderSummaryIdempotencyConflict(error)) throw error;
      return err(new DomainError('operation.conflict',
        'Reader summary idempotency key is unavailable for this request'));
    }
  }
}
