import { FixedClock, ok, tenantId, workspaceId } from '@social-monitor/shared-kernel';
import type { ReaderSummaryRequestUnitOfWork } from '../../application/contracts/reader-summary-request-unit-of-work';
import type { RequestReaderSummaryCommand } from '../../features/request-reader-summary/request-reader-summary.command';
import { ReaderSummaryJob } from '../../domain';
import { InMemoryReaderSummaryJobRepository } from '../persistence/in-memory-reader-summary-job.repository';
import { TransactionalReaderSummaryRequest } from './transactional-reader-summary-request';

const command: RequestReaderSummaryCommand = {
  tenantId: tenantId('TEST-tenant'),
  workspaceId: workspaceId('TEST-workspace'),
  scope: { type: 'workspace' },
  cadence: 'daily',
  idempotencyKey: 'TEST-request',
  correlationId: 'TEST-correlation',
};
const conflict = {
  code: 'P2002',
  meta: { modelName: 'ReaderSummaryJob', target: ['tenant_id', 'idempotency_key'] },
};
const replay = { ok: true, value: { created: false, readerSummaryJobId: 'TEST-winner' } };
const fixture = (strategy: 'legacy_v2' | 'jev_primary_v3' = 'jev_primary_v3') => {
  const execute = jest.fn();
  const unitOfWork: ReaderSummaryRequestUnitOfWork & { close(): Promise<void> } = {
    execute, close: async () => undefined,
  };
  const resolve = jest.fn(() => strategy);
  return { execute, resolve, request: new TransactionalReaderSummaryRequest(unitOfWork,
    { generate: () => 'TEST-new' }, new FixedClock(new Date('2026-12-04T00:00:00Z')), { resolve }) };
};

describe('transactional reader summary reconciliation', () => {
  it('reconciles the exact unique key after a proven rollback in a fresh transaction', async () => {
    const f = fixture();
    f.execute.mockRejectedValueOnce(conflict).mockResolvedValueOnce(replay);
    await expect(f.request.execute(command)).resolves.toEqual(replay);
    expect(f.execute).toHaveBeenCalledTimes(2);
    expect(f.resolve).toHaveBeenCalledTimes(1);
  });

  it('recognizes Prisma pg-adapter structured constraint fields', async () => {
    const f = fixture();
    f.execute.mockRejectedValueOnce({ code: 'P2002', meta: {
      modelName: 'ReaderSummaryJob',
      driverAdapterError: { cause: { constraint: { fields: ['tenant_id', 'idempotency_key'] } } },
    } }).mockResolvedValueOnce(replay);
    await expect(f.request.execute(command)).resolves.toEqual(replay);
  });

  it('returns a bounded conflict for a key hidden in another workspace', async () => {
    const f = fixture();
    f.execute.mockRejectedValue(conflict);
    await expect(f.request.execute(command)).resolves.toMatchObject({
      ok: false, error: { code: 'operation.conflict' },
    });
    expect(f.execute).toHaveBeenCalledTimes(2);
  });

  it.each([
    new Error('TEST lost commit acknowledgement'),
    { code: 'P2002', meta: { modelName: 'ReaderSummaryJob', target: ['id'] } },
    { code: 'P2002', meta: { modelName: 'UsageQuotaBucket', target: ['bucket_key'] } },
    { code: 'P2002', meta: { target: ['unknown'] } },
  ])('does not retry an uncertain acknowledgement or unrelated constraint', async (error) => {
    const f = fixture();
    f.execute.mockRejectedValue(error);
    await expect(f.request.execute(command)).rejects.toBe(error);
    expect(f.execute).toHaveBeenCalledTimes(1);
  });

  it('rejects unfenced legacy execution before reserving quota or writing a job', async () => {
    const f = fixture('legacy_v2');
    await expect(f.request.execute(command)).resolves.toMatchObject({
      ok: false, error: { code: 'operation.conflict' },
    });
    expect(f.execute).not.toHaveBeenCalled();
  });

  it.each([
    { cadence: 'daily' as const, timezone: 'Europe/Kyiv',
      before: '2026-12-04T21:59:59.999Z', after: '2026-12-04T22:00:00Z',
      startedAt: '2026-12-03T22:00:00.000Z' },
    { cadence: 'weekly' as const, timezone: 'UTC',
      before: '2026-12-06T23:59:59.999Z', after: '2026-12-07T00:00:00Z',
      startedAt: '2026-11-30T00:00:00.000Z' },
    { cadence: 'monthly' as const, timezone: 'UTC',
      before: '2026-12-31T23:59:59.999Z', after: '2027-01-01T00:00:00Z',
      startedAt: '2026-12-01T00:00:00.000Z' },
  ])('keeps the $cadence request period when a same-key race crosses its boundary', async (boundary) => {
    let now = boundary.before;
    const jobs = new InMemoryReaderSummaryJobRepository();
    const persistWinner = jobs.save.bind(jobs);
    jest.spyOn(jobs, 'save').mockImplementationOnce(async (job) => {
      // The competing transaction committed this same request before our
      // insert lost the unique-key race. Only its job survives the rollback.
      await persistWinner(ReaderSummaryJob.rehydrate({
        ...job.toSnapshot(), id: 'TEST-winner',
      }));
      now = boundary.after;
      throw conflict;
    });
    const queue = { canAccept: jest.fn(async () => true), enqueue: jest.fn(async () => undefined) };
    const quota = { reserveSummaryJob: jest.fn(async () => ok({
      remaining: 9, resetAt: '2027-01-02T00:00:00Z',
    })) };
    let transactions = 0;
    const unitOfWork: ReaderSummaryRequestUnitOfWork & { close(): Promise<void> } = {
      execute: (operation) => {
        transactions += 1;
        return operation({ jobs, queue, quota });
      },
      close: async () => undefined,
    };
    const request = new TransactionalReaderSummaryRequest(unitOfWork,
      { generate: () => 'TEST-loser' }, { now: () => new Date(now) },
      { resolve: () => 'jev_primary_v3' });
    await expect(request.execute({
      ...command, cadence: boundary.cadence, timezone: boundary.timezone,
    })).resolves.toMatchObject({
      ok: true, value: { created: false, readerSummaryJobId: 'TEST-winner',
        period: { startedAt: boundary.startedAt } },
    });
    expect(transactions).toBe(2);
    expect(quota.reserveSummaryJob).toHaveBeenCalledTimes(1);
    expect(queue.enqueue).not.toHaveBeenCalled();
  });
});
