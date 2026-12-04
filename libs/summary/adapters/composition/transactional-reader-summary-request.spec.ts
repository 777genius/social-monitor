import { FixedClock, ok, tenantId, workspaceId } from '@social-monitor/shared-kernel';
import type { ReaderSummaryRequestUnitOfWork } from '../../application/contracts/reader-summary-request-unit-of-work';
import type { RequestReaderSummaryCommand } from '../../features/request-reader-summary/request-reader-summary.command';
import { ReaderSummaryJob, type ReaderSummarySelectionStrategy } from '../../domain';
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
const redactedConflict = {
  code: 'P2002',
  meta: { modelName: 'ReaderSummaryJob', driverAdapterError: {
    cause: { originalCode: '23505', kind: 'UniqueConstraintViolation', constraint: undefined },
  } },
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

const scopedFixture = (initialStrategy: ReaderSummarySelectionStrategy = 'jev_primary_v3') => {
  let strategy = initialStrategy;
  const jobs = new InMemoryReaderSummaryJobRepository();
  const save = jest.spyOn(jobs, 'save');
  const queue = { canAccept: jest.fn(async () => true), enqueue: jest.fn(async () => undefined) };
  const quota = { reserveSummaryJob: jest.fn(async () => ok({
    remaining: 9, resetAt: '2026-12-04T01:00:00Z',
  })) };
  const unitOfWork: ReaderSummaryRequestUnitOfWork & { close(): Promise<void> } = {
    execute: operation => operation({ jobs, queue, quota }),
    close: async () => undefined,
  };
  const execute = jest.spyOn(unitOfWork, 'execute');
  return { jobs, save, queue, quota, execute,
    setStrategy: (value: ReaderSummarySelectionStrategy) => { strategy = value; },
    request: new TransactionalReaderSummaryRequest(unitOfWork,
      { generate: () => 'TEST-accepted' }, new FixedClock(new Date('2026-12-04T00:00:00Z')),
      { resolve: () => strategy }) };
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
    { changed: {}, replayed: true },
    { changed: { workspaceId: workspaceId('TEST-other-workspace') }, replayed: false },
    { changed: { scope: { type: 'interest' as const, interestId: 'TEST-other-interest' } }, replayed: false },
    { changed: { userId: 'TEST-other-user' }, replayed: false },
  ])('checks the scoped key and exact request after redacted PG uniqueness: %j', async ({ changed, replayed }) => {
    const f = scopedFixture();
    await f.request.execute(command);
    f.execute.mockClear(); f.save.mockClear(); f.queue.enqueue.mockClear();
    f.queue.canAccept.mockClear(); f.quota.reserveSummaryJob.mockClear();
    const find = jest.spyOn(f.jobs, 'findByIdempotencyKey');
    f.execute.mockRejectedValueOnce(redactedConflict);
    const result = await f.request.execute({ ...command, ...changed });
    expect(find).toHaveBeenCalledWith({ tenantId: command.tenantId,
      workspaceId: changed.workspaceId ?? command.workspaceId, idempotencyKey: command.idempotencyKey });
    expect(result).toMatchObject(replayed
      ? { ok: true, value: { created: false, readerSummaryJobId: 'TEST-accepted' } }
      : { ok: false, error: { code: 'operation.conflict' } });
    if (!replayed) expect(JSON.stringify(result)).not.toContain('TEST-accepted');
    expect(f.execute).toHaveBeenCalledTimes(2);
    expect(f.save).not.toHaveBeenCalled();
    expect(f.quota.reserveSummaryJob).not.toHaveBeenCalled();
    expect(f.queue.canAccept).not.toHaveBeenCalled();
    expect(f.queue.enqueue).not.toHaveBeenCalled();
  });

  it('does not create a replacement after a redacted uniqueness error without a visible scoped key', async () => {
    const f = scopedFixture();
    f.execute.mockRejectedValueOnce(redactedConflict);
    await expect(f.request.execute(command)).resolves.toMatchObject({
      ok: false, error: { code: 'operation.conflict' },
    });
    expect(f.save).not.toHaveBeenCalled();
    expect(f.quota.reserveSummaryJob).not.toHaveBeenCalled();
    expect(f.queue.enqueue).not.toHaveBeenCalled();
  });

  it.each([
    new Error('TEST lost commit acknowledgement'),
    { code: 'P2002', meta: { modelName: 'ReaderSummaryJob', target: ['id'] } },
    { code: 'P2002', meta: { modelName: 'UsageQuotaBucket', target: ['bucket_key'] } },
    { code: 'P2002', meta: { target: ['unknown'] } },
    { code: 'P2002', meta: { modelName: 'ReaderSummaryJob' } },
    { ...redactedConflict, meta: { ...redactedConflict.meta, modelName: 'UsageQuotaBucket' } },
  ])('does not retry an uncertain acknowledgement or unrelated constraint', async (error) => {
    const f = fixture();
    f.execute.mockRejectedValue(error);
    await expect(f.request.execute(command)).rejects.toBe(error);
    expect(f.execute).toHaveBeenCalledTimes(1);
  });

  it.each(['legacy_v2', 'jev_shadow'] as const)(
    'rejects a new %s request before reserving quota or writing a job', async (strategy) => {
      const f = scopedFixture(strategy);
      await expect(f.request.execute(command)).resolves.toMatchObject({
        ok: false, error: { code: 'operation.conflict' },
      });
      expect(f.save).not.toHaveBeenCalled();
      expect(f.quota.reserveSummaryJob).not.toHaveBeenCalled();
      expect(f.queue.canAccept).not.toHaveBeenCalled();
      expect(f.queue.enqueue).not.toHaveBeenCalled();
    });

  it.each(['legacy_v2', 'jev_shadow'] as const)(
    'reconciles an accepted V3 key after configuration rolls back to %s', async (strategy) => {
      const f = scopedFixture();
      // Simulate an accepted request whose HTTP acknowledgement was lost.
      await expect(f.request.execute(command)).resolves.toMatchObject({
        ok: true, value: { readerSummaryJobId: 'TEST-accepted', created: true },
      });
      f.setStrategy(strategy);
      await expect(f.request.execute(command)).resolves.toMatchObject({
        ok: true, value: { readerSummaryJobId: 'TEST-accepted', created: false },
      });
      expect(f.save).toHaveBeenCalledTimes(1);
      expect(f.quota.reserveSummaryJob).toHaveBeenCalledTimes(1);
      expect(f.queue.canAccept).toHaveBeenCalledTimes(1);
      expect(f.queue.enqueue).toHaveBeenCalledTimes(1);
    });

  it.each([
    { workspaceId: workspaceId('TEST-other-workspace') },
    { scope: { type: 'interest' as const, interestId: 'TEST-other-interest' } },
    { userId: 'TEST-other-user' },
    { period: { startedAt: new Date('2026-12-03T00:00:00Z'),
      endedAt: new Date('2026-12-04T00:00:00Z'), timezone: 'UTC' } },
  ])('keeps exact scoped replay checks after a configuration rollback: %j', async (changed) => {
    const f = scopedFixture();
    await f.request.execute(command);
    f.setStrategy('legacy_v2');
    await expect(f.request.execute({ ...command, ...changed })).resolves.toMatchObject({
      ok: false, error: { code: 'operation.conflict' },
    });
    expect(f.save).toHaveBeenCalledTimes(1);
    expect(f.quota.reserveSummaryJob).toHaveBeenCalledTimes(1);
    expect(f.queue.enqueue).toHaveBeenCalledTimes(1);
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
