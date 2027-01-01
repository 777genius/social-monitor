import { Test } from '@nestjs/testing';
import { SystemClock, tenantId, workspaceId } from '@social-monitor/shared-kernel';
import { IngestionWorkerModule } from '../../apps/ingestion-worker/src/ingestion-worker.module';
import { InMemoryScanAttemptRepository } from '../../libs/ingestion/adapters/persistence/in-memory-scan-attempt.repository';
import { InMemorySourceItemRepository } from '../../libs/ingestion/adapters/persistence/in-memory-source-item.repository';
import { InMemoryScanCursorRepository } from '../../libs/ingestion/adapters/persistence/in-memory-scan-cursor.repository';
import { InMemoryFeedItemReadRepository } from '../../libs/feed/adapters/persistence/in-memory-feed-item-read.repository';
import { RegistrySourceFetcherAdapter } from '../../libs/ingestion/adapters/source/registry-source-fetcher.adapter';
import { ExecuteScanCommandHandler } from '../../libs/ingestion/interfaces/queue/execute-scan-command.handler';
import { useProviderInitializationTestEnvironment } from './support/provider-initialization-test-env';
import { buildProviderRegistry } from '../../scripts/lib/clean-real-day-source-providers';

it('starts the worker and ingests a later source when Reddit initialization fails', async () => {
  const restoreEnvironment = useProviderInitializationTestEnvironment();
  let network: jest.SpiedFunction<typeof globalThis.fetch> | undefined;
  process.env.REDDIT_REFRESH_TOKEN_URL = 'http://example.invalid/synthetic-private-path';
  let moduleRef: Awaited<ReturnType<ReturnType<typeof Test.createTestingModule>['compile']>> | undefined;
  try {
    network = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network in synthetic test'));
    const registry = buildProviderRegistry(new SystemClock(), true);
    const healthy = await registry.getProvider('hacker-news');
    if (healthy === null) throw new Error('Synthetic healthy provider unavailable');
    jest.spyOn(healthy, 'scan').mockResolvedValue({ items: [{ externalId: 'synthetic-hn-item',
      canonicalUrl: 'https://example.test/hn-item', title: 'Synthetic', body: 'Synthetic',
      publishedAt: new Date('2026-12-05T10:00:00.000Z') }], warnings: [], nextCursor: 'synthetic-next' });
    moduleRef = await Test.createTestingModule({ imports: [IngestionWorkerModule] })
      .overrideProvider(RegistrySourceFetcherAdapter).useValue(new RegistrySourceFetcherAdapter(registry)).compile();
    await moduleRef.init();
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
      .toMatchObject({ status: 'failed', terminalFailure: true });
    expect((await attempts.findByScanJob({ ...scope, scanJobId: 'job-healthy-hn' }))?.toSnapshot())
      .toMatchObject({ status: 'succeeded', inserted: 1, projected: 1 });
    expect(sourceItems.all()).toHaveLength(1);
    const cursors = moduleRef.get(InMemoryScanCursorRepository);
    expect(await cursors.findBySourceBinding({ ...scope, sourceBindingId: 'failed-reddit', providerKey: 'reddit' })).toBeNull();
    expect(await cursors.findBySourceBinding({ ...scope, sourceBindingId: 'healthy-hn', providerKey: 'hacker-news' }))
      .toMatchObject({ cursor: 'synthetic-next' });
    const feed = moduleRef.get(InMemoryFeedItemReadRepository);
    expect((await feed.list({ ...scope, interestId: 'interest-fixture', limit: 10 })).items).toHaveLength(1);
    expect(network).not.toHaveBeenCalled();
  } finally {
    try { await moduleRef?.close(); } finally {
      try { network?.mockRestore(); } finally { restoreEnvironment(); }
    }
  }
});
