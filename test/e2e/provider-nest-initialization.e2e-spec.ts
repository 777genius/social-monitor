import { useSourceIsolationTestEnvironment } from './support/source-isolation-test-env';
import { Test } from '@nestjs/testing';
import { status } from '@grpc/grpc-js';
import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import { IngestionWorkerModule } from '../../apps/ingestion-worker/src/ingestion-worker.module';
import { InMemoryScanAttemptRepository } from '../../libs/ingestion/adapters/persistence/in-memory-scan-attempt.repository';
import { InMemorySourceItemRepository } from '../../libs/ingestion/adapters/persistence/in-memory-source-item.repository';
import { InMemoryScanCursorRepository } from '../../libs/ingestion/adapters/persistence/in-memory-scan-cursor.repository';
import { InMemoryFeedItemReadRepository } from '../../libs/feed/adapters/persistence/in-memory-feed-item-read.repository';
import { InMemorySourceProviderRegistry } from '../../libs/ingestion/adapters/source/in-memory-source-provider.registry';
import { GrpcXDailyCollectorClient } from '../../libs/ingestion/adapters/source/x-twitter-experimental-daily/grpc-x-daily-collector-client';
import { ExecuteScanCommandHandler } from '../../libs/ingestion/interfaces/queue/execute-scan-command.handler';

let restoreSourceIsolationEnvironment: (() => void) | undefined;
let isolatedFetch: jest.SpiedFunction<typeof globalThis.fetch> | undefined;
beforeEach(() => {
  restoreSourceIsolationEnvironment = useSourceIsolationTestEnvironment();
  try { isolatedFetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network in synthetic test')); }
  catch (error) { restoreSourceIsolationEnvironment(); throw error; }
});

it.each([
  [status.PERMISSION_DENIED, 'auth_failed', false],
  [status.RESOURCE_EXHAUSTED, 'rate_limited', true],
] as const)('isolates an X collector failure %s from a healthy source', async (code, kind, retryable) => {
  process.env.X_COLLECTOR_ENABLED = '1';
  process.env.X_COLLECTOR_GRPC_ADDRESS = '127.0.0.1:54321';
  const collector = jest.fn().mockRejectedValue(Object.assign(new Error('Synthetic X failure'), { code }));
  const connect = jest.spyOn(GrpcXDailyCollectorClient, 'connect').mockReturnValue({
    collectDailySearch: collector,
  } as unknown as GrpcXDailyCollectorClient);
  let moduleRef: Awaited<ReturnType<ReturnType<typeof Test.createTestingModule>['compile']>> | undefined;
  try {
    moduleRef = await Test.createTestingModule({ imports: [IngestionWorkerModule] }).compile();
    await moduleRef.init();
    const healthy = await moduleRef.get(InMemorySourceProviderRegistry).getProvider('hacker-news');
    if (!healthy) throw new Error('Synthetic healthy provider unavailable');
    jest.spyOn(healthy, 'scan').mockResolvedValue({ items: [{ externalId: 'synthetic-hn-item',
      canonicalUrl: 'https://example.test/hn-item', title: 'Synthetic', body: 'Synthetic',
      publishedAt: new Date('2026-12-05T10:00:00.000Z') }], warnings: [], nextCursor: 'synthetic-next' });
    const handler = moduleRef.get(ExecuteScanCommandHandler);
    const scope = { tenantId: tenantId('11111111-1111-4111-8111-111111111111'),
      workspaceId: workspaceId('22222222-2222-4222-8222-222222222222') };
    const command = (binding: string, providerKey: string) => ({ commandId: binding,
      commandType: 'ingestion.scan.execute', schemaVersion: 1, correlationId: 'synthetic',
      payload: { ...scope, scanJobId: `job-${binding}`, interestId: 'interest-fixture', sourceBindingId: binding,
        scanPolicyId: `policy-${binding}`, providerKey, sourceQuery: { mode: 'search' as const, query: 'synthetic' }, retryBudget: 0 } });
    await expect(handler.handle(command('failed-x', 'x-twitter'))).rejects.toThrow('Synthetic X failure');
    await expect(handler.handle(command('healthy-hn', 'hacker-news'))).resolves.toMatchObject({ inserted: 1, projected: 1 });
    const attempts = moduleRef.get(InMemoryScanAttemptRepository);
    expect((await attempts.findByScanJob({ ...scope, scanJobId: 'job-failed-x' }))?.toSnapshot())
      .toMatchObject({ status: 'failed', failureMetadata: expect.objectContaining({ providerKey: 'x-twitter', kind, retryable }) });
    expect((await attempts.findByScanJob({ ...scope, scanJobId: 'job-healthy-hn' }))?.toSnapshot())
      .toMatchObject({ status: 'succeeded', inserted: 1, projected: 1 });
    const cursors = moduleRef.get(InMemoryScanCursorRepository);
    expect(await cursors.findBySourceBinding({ ...scope, sourceBindingId: 'failed-x', providerKey: 'x-twitter' })).toBeNull();
    expect(await cursors.findBySourceBinding({ ...scope, sourceBindingId: 'healthy-hn', providerKey: 'hacker-news' }))
      .toMatchObject({ cursor: 'synthetic-next' });
    expect(moduleRef.get(InMemorySourceItemRepository).all()).toHaveLength(1);
    expect((await moduleRef.get(InMemoryFeedItemReadRepository).list({ ...scope, interestId: 'interest-fixture', limit: 10 })).items).toHaveLength(1);
    expect(collector).toHaveBeenCalledTimes(1);
  } finally {
    try { await moduleRef?.close(); } finally { connect.mockRestore(); }
  }
});
afterEach(() => {
  try { expect(isolatedFetch).not.toHaveBeenCalled(); }
  finally {
    try { isolatedFetch?.mockRestore(); } finally { restoreSourceIsolationEnvironment?.(); }
  }
});

it('continues a real Nest source registry scan after invalid Reddit initialization', async () => {
  const changes = { REDDIT_APP_CLIENT_ID: 'synthetic-id', REDDIT_APP_CLIENT_SECRET: 'synthetic-secret',
    REDDIT_APP_TOKEN_URL: 'http://example.invalid/synthetic-private-path' };
  const old = Object.fromEntries(Object.keys(changes).map((key) => [key, process.env[key]]));
  Object.assign(process.env, changes);
  let moduleRef: Awaited<ReturnType<ReturnType<typeof Test.createTestingModule>['compile']>> | undefined;
  try {
    moduleRef = await Test.createTestingModule({ imports: [IngestionWorkerModule] }).compile();
    await moduleRef.init();
    const registry = moduleRef.get(InMemorySourceProviderRegistry);
    const healthy = await registry.getProvider('hacker-news');
    if (healthy === null) throw new Error('Synthetic healthy provider unavailable');
    jest.spyOn(healthy, 'scan').mockResolvedValue({ items: [{ externalId: 'synthetic-hn-item',
      canonicalUrl: 'https://example.test/hn-item', title: 'Synthetic', body: 'Synthetic',
      publishedAt: new Date('2026-12-05T10:00:00.000Z') }], warnings: [], nextCursor: 'synthetic-next' });
    const handler = moduleRef.get(ExecuteScanCommandHandler);
    const attempts = moduleRef.get(InMemoryScanAttemptRepository);
    const sourceItems = moduleRef.get(InMemorySourceItemRepository);
    const scope = { tenantId: tenantId('11111111-1111-4111-8111-111111111111'),
      workspaceId: workspaceId('22222222-2222-4222-8222-222222222222') };
    const command = (binding: string, providerKey: string) => ({ commandId: binding,
      commandType: 'ingestion.scan.execute', schemaVersion: 1, correlationId: 'synthetic',
      payload: { ...scope, scanJobId: `job-${binding}`, interestId: 'interest-fixture', sourceBindingId: binding,
        scanPolicyId: `policy-${binding}`, providerKey, sourceQuery: { mode: 'search' as const, query: 'synthetic' }, retryBudget: 0 } });
    await expect(handler.handle(command('failed-reddit', 'reddit'))).rejects.toThrow('Provider initialization failed');
    await expect(handler.handle(command('healthy-hn', 'hacker-news'))).resolves.toMatchObject({ inserted: 1, projected: 1 });
    expect((await attempts.findByScanJob({ ...scope, scanJobId: 'job-failed-reddit' }))?.toSnapshot())
      .toMatchObject({ status: 'failed', terminalFailure: true,
        failureMetadata: expect.objectContaining({ providerKey: 'reddit', kind: 'unknown', retryable: false }) });
    expect((await attempts.findByScanJob({ ...scope, scanJobId: 'job-healthy-hn' }))?.toSnapshot())
      .toMatchObject({ status: 'succeeded', inserted: 1, projected: 1 });
    expect(sourceItems.all()).toHaveLength(1);
  } finally {
    await moduleRef?.close();
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
