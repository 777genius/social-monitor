import { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import { FixedClock, SystemClock, CryptoIdGenerator, tenantId, workspaceId } from '@social-monitor/shared-kernel';
import { defaultPostgresRuntimePoolConfig, runWithTenantDatabaseAccess } from '@social-monitor/platform-persistence';
import { PrismaEventStoreConnection } from '@social-monitor/platform-events/adapters/prisma';
import { CommandOutboxDispatcher } from '@social-monitor/platform-queue';
import { PrismaCommandOutboxStoreAdapter } from '@social-monitor/platform-queue/adapters/prisma';
import { PrismaReaderSummaryRequestUnitOfWork } from '@social-monitor/summary/adapters/composition/prisma-reader-summary-request-unit-of-work';
import { TransactionalReaderSummaryRequest } from '@social-monitor/summary/adapters/composition/transactional-reader-summary-request';
import { PrismaSummaryConnection } from '@social-monitor/summary/adapters/persistence/prisma/prisma-summary-connection';
import { PrismaReaderSummaryJobRepository } from '@social-monitor/summary/adapters/persistence/prisma/prisma-reader-summary-job.repository';
import { ExecuteReaderSummaryJobUseCase } from '@social-monitor/summary/features/execute-reader-summary-job/execute-reader-summary-job.use-case';
import { readerSummaryPromotionControl, NOOP_READER_SUMMARY_PROMOTION_METRICS } from '@social-monitor/summary/features/execute-reader-summary-job/reader-summary-promotion-control';

const socket = process.env.TEST_READER_SUMMARY_PG_SOCKET;
const database = process.env.TEST_READER_SUMMARY_PG_DB;
if (!socket?.includes('TEST-reader-summary-') || !database ||
    !/^test_reader_summary_[a-z0-9_]+$/u.test(database)) throw Error('Synthetic PostgreSQL database required');
const url = 'postgresql://test_summary_runtime:password@localhost:5432/' + database + '?host=' + socket;
const connect = async () => {
  const admin = new Client({ host: socket, user: 'postgres', password: 'password', database });
  await admin.connect();
  return admin;
};
const clock = new FixedClock(new Date('2026-12-04T10:00:00Z'));
const input = (scope: { tenantId: string; workspaceId: string }, key: string) => ({
  tenantId: tenantId(scope.tenantId), workspaceId: workspaceId(scope.workspaceId),
  scope: { type: 'workspace' as const }, cadence: 'daily' as const,
  period: { startedAt: new Date('2026-12-02T22:00:00Z'), endedAt: new Date('2026-12-03T22:00:00Z'), timezone: 'Europe/Kyiv' },
  idempotencyKey: key, correlationId: 'TEST-reliability',
});

test('concurrent same-key requests create one durable job, quota and command; hidden keys stay isolated', async () => {
  const admin = await connect();
  const uow = await PrismaReaderSummaryRequestUnitOfWork.create(defaultPostgresRuntimePoolConfig(url, 'daily-runner'), clock, 10);
  const request = new TransactionalReaderSummaryRequest(uow, { generate: randomUUID }, clock, { resolve: () => 'jev_primary_v3' });
  const scope = { tenantId: 'dededede-6666-4666-8666-666666666666', workspaceId: 'efefefef-6666-4666-8666-666666666666' };
  const submit = (selected = scope) => runWithTenantDatabaseAccess(selected, () => request.execute(input(selected, 'TEST-same-key')));
  try {
    const [first, second] = await Promise.all([submit(), submit()]);
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) throw Error('TEST concurrent request rejected');
    expect(first.value.readerSummaryJobId).toBe(second.value.readerSummaryJobId);
    expect([first.value.created, second.value.created].sort()).toEqual([false, true]);
    const rolledBack = new TransactionalReaderSummaryRequest(uow, { generate: randomUUID },
      clock, { resolve: () => 'legacy_v2' });
    await expect(runWithTenantDatabaseAccess(scope, () =>
      rolledBack.execute(input(scope, 'TEST-same-key')))).resolves.toMatchObject({
      ok: true, value: { readerSummaryJobId: first.value.readerSummaryJobId, created: false },
    });
    const hidden = await submit({ ...scope, workspaceId: 'efefefef-7777-4777-8777-777777777777' });
    expect(hidden).toMatchObject({ ok: false, error: { code: 'operation.conflict' } });
    expect(JSON.stringify(hidden)).not.toContain(first.value.readerSummaryJobId);
    const rows = await admin.query("SELECT (SELECT count(*) FROM reader_summary_jobs WHERE tenant_id=$1::uuid) jobs,(SELECT sum(consumed) FROM usage_quota_buckets WHERE tenant_id=$1::uuid) quota,(SELECT count(*) FROM outbox_events WHERE tenant_id=$1::uuid) outbox", [scope.tenantId]);
    expect(rows.rows[0]).toEqual({ jobs: '1', quota: '1', outbox: '1' });
    const different = await submit({ tenantId: 'dededede-7777-4777-8777-777777777777', workspaceId: 'efefefef-7777-4777-8777-777777777777' });
    expect(different).toMatchObject({ ok: true, value: { created: true } });
  } finally {
    await uow.close();
    await admin.end();
  }
}, 30000);

test('exhausted dispatch settles a requested job, rejects late execution, and preserves claimed work', async () => {
  const admin = await connect();
  const config = defaultPostgresRuntimePoolConfig(url, 'daily-runner');
  const uow = await PrismaReaderSummaryRequestUnitOfWork.create(config, clock, 10);
  const request = new TransactionalReaderSummaryRequest(uow, { generate: randomUUID }, clock, { resolve: () => 'jev_primary_v3' });
  const events = await PrismaEventStoreConnection.create(config);
  const summary = await PrismaSummaryConnection.create(config);
  const jobs = new PrismaReaderSummaryJobRepository(summary);
  const scope = { tenantId: 'dededede-8888-4888-8888-888888888888', workspaceId: 'efefefef-8888-4888-8888-888888888888' };
  const dispatch = new CommandOutboxDispatcher(new PrismaCommandOutboxStoreAdapter(events),
    { publish: async () => { throw Error('TEST broker outage'); } }, new CryptoIdGenerator(), new SystemClock(),
    { maxAttempts: 1 });
  try {
    // Prior test commands are already accepted; exclude them from this fixture's relay batch.
    await admin.query("UPDATE outbox_events SET status='PUBLISHED' WHERE tenant_id<>$1::uuid", [scope.tenantId]);
    const created = await runWithTenantDatabaseAccess(scope, () => request.execute(input(scope, 'TEST-terminal')));
    if (!created.ok) throw created.error;
    expect(await dispatch.dispatchBatch(10)).toMatchObject({ failed: 1, published: 0 });
    const query = { tenantId: tenantId(scope.tenantId), workspaceId: workspaceId(scope.workspaceId), readerSummaryJobId: created.value.readerSummaryJobId };
    const job = await runWithTenantDatabaseAccess(scope, () => jobs.findById(query));
    expect(job?.toSnapshot()).toMatchObject({ status: 'failed', terminalFailureCode: 'dispatch_exhausted' });
    const model = { generate: jest.fn(() => { throw Error('TEST unexpected provider call'); }) };
    const execute = new ExecuteReaderSummaryJobUseCase(jobs, {} as never, {} as never, {} as never,
      model as never, {} as never, { generate: randomUUID }, clock,
      readerSummaryPromotionControl(NOOP_READER_SUMMARY_PROMOTION_METRICS));
    await expect(runWithTenantDatabaseAccess(scope, () => execute.execute(query)))
      .resolves.toMatchObject({ ok: true, value: { status: 'failed' } });
    expect(model.generate).not.toHaveBeenCalled();
    await expect(runWithTenantDatabaseAccess(scope, () => request.execute(input(scope, 'TEST-terminal'))))
      .resolves.toMatchObject({ ok: true, value: { created: false, status: 'failed' } });

    const claimed = await runWithTenantDatabaseAccess(scope, () => request.execute(input(scope, 'TEST-claimed')));
    if (!claimed.ok) throw claimed.error;
    await admin.query("UPDATE reader_summary_jobs SET status='RUNNING',started_at=clock_timestamp(),failure_reason='v3_provider_started' WHERE id=$1::uuid", [claimed.value.readerSummaryJobId]);
    expect(await dispatch.dispatchBatch(10)).toMatchObject({ failed: 1, published: 0 });
    const durable = await admin.query('SELECT status,failure_reason,terminal_failure_code FROM reader_summary_jobs WHERE id=$1::uuid', [claimed.value.readerSummaryJobId]);
    expect(durable.rows[0]).toEqual({ status: 'RUNNING', failure_reason: 'v3_provider_started', terminal_failure_code: null });
  } finally {
    await Promise.all([uow.close(), events.close(), summary.close()]);
    await admin.end();
  }
}, 30000);
