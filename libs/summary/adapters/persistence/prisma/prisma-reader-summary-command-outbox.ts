import { withPrismaWriteRetry } from '@social-monitor/platform-persistence';
import { EXECUTE_READER_SUMMARY_JOB_COMMAND_TYPE, type ReaderSummaryJobQueuePort, type EnqueueReaderSummaryJobCommand } from '../../../ports';
import type { PrismaSummaryClient } from './prisma-summary-client';

export type PrismaReaderSummaryCommandClient = {
  readonly outboxEvent: PrismaSummaryClient['outboxEvent'] & {
    count(args: {readonly where: {readonly tenantId:string;readonly workspaceId:string;readonly messageKind:'COMMAND';readonly eventType:string;readonly status:'PENDING'}}): Promise<number>;
  };
};
/** Transaction-bound outbox; caller owns retries and commit. */
export class PrismaReaderSummaryCommandOutbox implements ReaderSummaryJobQueuePort {
  constructor(private readonly prisma: PrismaReaderSummaryCommandClient, private readonly maxPending: number) {
    if (!Number.isSafeInteger(maxPending) || maxPending < 1) throw new Error('Invalid reader summary outbox capacity');
  }
  async canAccept(command: EnqueueReaderSummaryJobCommand): Promise<boolean> {
    const pending = await this.prisma.outboxEvent.count({where:{tenantId:command.tenantId,workspaceId:command.workspaceId,messageKind:'COMMAND',eventType:EXECUTE_READER_SUMMARY_JOB_COMMAND_TYPE,status:'PENDING'}});
    return pending < this.maxPending;
  }
  async enqueue(command: EnqueueReaderSummaryJobCommand): Promise<void> {
    await withPrismaWriteRetry(() => this.prisma.outboxEvent.create({data:{
      id:command.readerSummaryJobId,tenantId:command.tenantId,workspaceId:command.workspaceId,
      messageKind:'COMMAND',eventType:EXECUTE_READER_SUMMARY_JOB_COMMAND_TYPE,schemaVersion:1,
      payload:{tenantId:command.tenantId,workspaceId:command.workspaceId,readerSummaryJobId:command.readerSummaryJobId},
      correlationId:command.correlationId,causationId:command.causationId,
    }}), {maxAttempts:1});
  }
}
