import { FixedClock, tenantId, workspaceId } from '@social-monitor/shared-kernel';
import type { ReaderSummaryRequestUnitOfWork } from '../../application/contracts/reader-summary-request-unit-of-work';
import type { RequestReaderSummaryCommand } from '../../features/request-reader-summary/request-reader-summary.command';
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
});
