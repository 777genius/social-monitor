import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import type { PrismaIngestionClient } from './prisma-ingestion-client';
import { resolveAttemptAdmissionId } from './prisma-attempt-admission-id';
import { PrismaScanLeaseAdapter } from './prisma-scan-lease.adapter';

const admission = '70000000-0000-4000-8000-000000000005';
const scope = { tenantId: tenantId('70000000-0000-4000-8000-000000000001'),
  workspaceId: workspaceId('70000000-0000-4000-8000-000000000002'),
  sourceBindingId: '70000000-0000-4000-8000-000000000003',
  scanJobId: '70000000-0000-4000-8000-000000000008', providerKey: 'fake-source',
  workerId: 'fixture', leasedAt: new Date('2026-12-01T00:00:00Z'), ttlSeconds: 60 };

function fixture(rows: readonly { admission_id: string }[]) {
  const query = jest.fn(async () => rows);
  const admissionCreate = jest.fn(async () => ({}));
  const leaseCreate = jest.fn(async ({ data }: { data: Record<string, unknown> }) => data);
  const transaction = { $queryRaw: query, sourceScanAdmission: { create: admissionCreate },
    scanLeaseEntry: { create: leaseCreate, deleteMany: jest.fn(async () => ({ count: 0 })) } };
  const invoke = jest.fn(async (operation: (value: typeof transaction) => Promise<unknown>) => operation(transaction));
  const client = { $transaction: invoke } as unknown as PrismaIngestionClient;
  const ids = { generate: jest.fn().mockReturnValueOnce('fixture-lease').mockReturnValueOnce('untrusted-generated-id') };
  return { adapter: new PrismaScanLeaseAdapter(client, ids, resolveAttemptAdmissionId), client, ids, query, admissionCreate, leaseCreate, invoke };
}

it('obtains the attempt identity and creates its admission and lease in one transaction', async () => {
  const f = fixture([{ admission_id: admission }]);
  await expect(f.adapter.acquire(scope)).resolves.toMatchObject({ sourceAdmissionId: admission,
    sourceBindingId: scope.sourceBindingId, scanJobId: scope.scanJobId, retainOnFailure: true });
  expect(f.invoke).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'Serializable' });
  expect(f.query.mock.calls[0]?.slice(1)).toEqual([scope.tenantId, scope.workspaceId, scope.sourceBindingId,
    scope.providerKey, scope.scanJobId]);
  expect(f.admissionCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ id: admission, scanJobId: scope.scanJobId }) });
  expect(f.query.mock.invocationCallOrder[0]).toBeLessThan(f.admissionCreate.mock.invocationCallOrder[0]!);
  expect(f.admissionCreate.mock.invocationCallOrder[0]).toBeLessThan(f.leaseCreate.mock.invocationCallOrder[0]!);
});

it.each([{ rows: [] }, { rows: [{ admission_id: 'bad-id' }] },
  { rows: [{ admission_id: admission }, { admission_id: admission }] }])(
  'fails closed before creating any rows when the identity result is invalid: %j', async ({ rows }) => {
    const f = fixture(rows);
    await expect(f.adapter.acquire(scope)).rejects.toThrow('Attempt admission identity unavailable');
    expect(f.admissionCreate).not.toHaveBeenCalled();
    expect(f.leaseCreate).not.toHaveBeenCalled();
  });

it('propagates a denied attempt instead of falling back to a random identity', async () => {
  const f = fixture([{ admission_id: admission }]);
  f.query.mockRejectedValue(new Error('source attempt authority unavailable'));
  await expect(f.adapter.acquire(scope)).rejects.toThrow('source attempt authority unavailable');
  expect(f.admissionCreate).not.toHaveBeenCalled();
  expect(f.leaseCreate).not.toHaveBeenCalled();
});

it('does not fall back to an unscoped lease when attempt-bound mode is selected', async () => {
  const f = fixture([{ admission_id: admission }]);
  await expect(f.adapter.acquire({ ...scope, sourceBindingId: undefined }))
    .rejects.toThrow('Attempt-bound lease requires a source binding');
  expect(f.invoke).not.toHaveBeenCalled();
  expect(f.leaseCreate).not.toHaveBeenCalled();
});

it('retains the existing admission behavior when no attempt resolver is configured', async () => {
  const f = fixture([{ admission_id: admission }]);
  const adapter = new PrismaScanLeaseAdapter(f.client, f.ids);
  await expect(adapter.acquire(scope)).resolves.toMatchObject({ sourceAdmissionId: 'untrusted-generated-id' });
  expect(f.query).not.toHaveBeenCalled();
  expect(f.admissionCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ id: 'untrusted-generated-id' }) });
});

it('retries a serialization conflict using the database-bound identity', async () => {
  const f = fixture([{ admission_id: admission }]);
  f.query.mockRejectedValueOnce(Object.assign(new Error('synthetic serialization conflict'), { code: '40001' }));
  await expect(f.adapter.acquire(scope)).resolves.toMatchObject({ sourceAdmissionId: admission, fencingToken: 'fixture-lease' });
  expect(f.query).toHaveBeenCalledTimes(2);
  expect(f.admissionCreate).toHaveBeenCalledTimes(1);
  expect(f.ids.generate).toHaveBeenCalledTimes(2);
});
