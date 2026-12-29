import { Test } from '@nestjs/testing';
import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import { IngestionWorkerModule } from '../../apps/ingestion-worker/src/ingestion-worker.module';
import { InMemoryScanCursorRepository } from '../../libs/ingestion/adapters/persistence/in-memory-scan-cursor.repository';
import { InMemorySourceItemRepository } from '../../libs/ingestion/adapters/persistence/in-memory-source-item.repository';
import { InMemoryFeedItemReadRepository } from '../../libs/feed/adapters/persistence/in-memory-feed-item-read.repository';
import { RegistrySourceFetcherAdapter } from '../../libs/ingestion/adapters/source/registry-source-fetcher.adapter';
import { ExecuteScanCommandHandler } from '../../libs/ingestion/interfaces/queue/execute-scan-command.handler';
import { SourceFetchError, type FetchSourceItemsCommand, type SourceFetcherPort } from '../../libs/ingestion/ports';
import { deterministicTestUuid } from './support/deterministic-test-uuid';
import { useProviderInitializationTestEnvironment } from './support/provider-initialization-test-env';

let restoreEnvironment: (() => void) | undefined;
let network: jest.SpiedFunction<typeof globalThis.fetch> | undefined;
beforeEach(() => {
  restoreEnvironment = useProviderInitializationTestEnvironment();
  try { network = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network in synthetic test')); }
  catch (error) { restoreEnvironment(); throw error; }
});
afterEach(() => {
  try { expect(network).not.toHaveBeenCalled(); }
  finally { try { network?.mockRestore(); } finally { restoreEnvironment?.(); } }
});

class OneUnavailableSource implements SourceFetcherPort {
  constructor(private readonly unavailable = 'source-unavailable') {}
  async fetch(command: FetchSourceItemsCommand) {
    if (command.sourceBindingId === this.unavailable) {
      throw new SourceFetchError({ providerKey: command.providerKey, kind: 'rate_limited',
        retryable: true, message: 'synthetic provider rate limit' });
    }
    return { items: [1, 2].map((number) => ({
      externalId: `${command.sourceBindingId}-${number}`,
      canonicalUrl: `https://example.test/${command.sourceBindingId}/${number}`,
      title: `Fixture post ${number}`, body: 'Synthetic source item',
      publishedAt: new Date('2026-12-05T10:00:00.000Z'),
    })), nextCursor: 'synthetic-next-cursor', warnings: [] };
  }
}


describe('provider circuit isolation (e2e)', () => {
  it('continues collecting a healthy binding when another binding of the same provider fails', async () => {
    const delegate = new OneUnavailableSource('failed-binding');
    const calls: string[] = [];
    const fetcher: SourceFetcherPort = { fetch: async (input) => {
      calls.push(input.sourceBindingId);
      return delegate.fetch(input);
    } };
    const moduleRef = await Test.createTestingModule({ imports: [IngestionWorkerModule] })
      .overrideProvider(RegistrySourceFetcherAdapter).useValue(fetcher).compile();
    try {
      await moduleRef.init();
      const handler = moduleRef.get(ExecuteScanCommandHandler);
      const scope = { tenantId: tenantId(deterministicTestUuid('tenant-same-provider')),
        workspaceId: workspaceId(deterministicTestUuid('workspace-same-provider')) };
      const command = (binding: string, job: string) => ({ commandId: job, commandType: 'ingestion.scan.execute',
        schemaVersion: 1, correlationId: `correlation-${job}`, causationId: `request-${job}`,
        payload: { ...scope, scanJobId: job, interestId: 'interest-fixture', sourceBindingId: binding,
          scanPolicyId: `policy-${binding}`, providerKey: 'fake-source',
          sourceQuery: { mode: 'search' as const, query: 'synthetic query' }, retryBudget: 0 } });
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        await expect(handler.handle(command('failed-binding', `failed-${attempt}`))).rejects.toThrow('synthetic provider rate limit');
      }
      await expect(handler.handle(command('failed-binding', 'failed-circuit-check'))).rejects.toThrow('Source provider circuit is open');
      expect(calls).toEqual(['failed-binding', 'failed-binding', 'failed-binding']);
      await expect(handler.handle(command('healthy-binding', 'healthy'))).resolves.toMatchObject({ fetched: 2, inserted: 2, projected: 2 });
      expect(calls).toEqual(['failed-binding', 'failed-binding', 'failed-binding', 'healthy-binding']);
      const cursors = moduleRef.get(InMemoryScanCursorRepository);
      expect(await cursors.findBySourceBinding({ ...scope, sourceBindingId: 'failed-binding', providerKey: 'fake-source' })).toBeNull();
      expect(await cursors.findBySourceBinding({ ...scope, sourceBindingId: 'healthy-binding', providerKey: 'fake-source' })).toMatchObject({ cursor: 'synthetic-next-cursor' });
      expect(moduleRef.get(InMemorySourceItemRepository).all()).toHaveLength(2);
      expect((await moduleRef.get(InMemoryFeedItemReadRepository).list({ ...scope, interestId: 'interest-fixture', limit: 10 })).items).toHaveLength(2);
    } finally { await moduleRef.close(); }
  });

  it('does not carry an open circuit to a different provider on the same binding', async () => {
    const healthy = new OneUnavailableSource('not-the-binding');
    const calls: string[] = [];
    const fetcher: SourceFetcherPort = {
      async fetch(input) {
        calls.push(input.providerKey);
        if (input.providerKey === 'old-provider') {
          throw new SourceFetchError({ providerKey: input.providerKey, kind: 'unavailable',
            retryable: false, message: 'synthetic old-provider outage' });
        }
        return healthy.fetch(input);
      },
    };
    const moduleRef = await Test.createTestingModule({ imports: [IngestionWorkerModule] })
      .overrideProvider(RegistrySourceFetcherAdapter).useValue(fetcher).compile();
    try {
      await moduleRef.init();
      const handler = moduleRef.get(ExecuteScanCommandHandler);
      const scope = { tenantId: tenantId(deterministicTestUuid('tenant-provider-swap')),
        workspaceId: workspaceId(deterministicTestUuid('workspace-provider-swap')) };
      const command = (providerKey: string, job: string) => ({
        commandId: job, commandType: 'ingestion.scan.execute', schemaVersion: 1,
        correlationId: `correlation-${job}`, causationId: `request-${job}`,
        payload: { ...scope, scanJobId: job, interestId: 'interest-fixture', sourceBindingId: 'binding-fixture',
          scanPolicyId: 'policy-fixture', providerKey,
          sourceQuery: { mode: 'search' as const, query: 'synthetic query' }, retryBudget: 0 },
      });
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        await expect(handler.handle(command('old-provider', `old-scan-${attempt}`)))
          .rejects.toThrow('synthetic old-provider outage');
      }
      await expect(handler.handle(command('old-provider', 'old-circuit-check'))).rejects.toThrow('Source provider circuit is open');
      expect(calls).toEqual(['old-provider', 'old-provider', 'old-provider']);
      await expect(handler.handle(command('new-provider', 'new-scan')))
        .resolves.toMatchObject({ fetched: 2, inserted: 2, projected: 2 });
      expect(calls).toEqual(['old-provider', 'old-provider', 'old-provider', 'new-provider']);
      const cursors = moduleRef.get(InMemoryScanCursorRepository);
      expect(await cursors.findBySourceBinding({ ...scope, sourceBindingId: 'binding-fixture', providerKey: 'new-provider' }))
        .toMatchObject({ cursor: 'synthetic-next-cursor' });
    } finally {
      await moduleRef.close();
    }
  });

  it('keeps source circuits separate when binding and provider names contain separators', async () => {
    const healthy = new OneUnavailableSource('not-the-binding');
    const fetcher: SourceFetcherPort = {
      async fetch(input) {
        if (input.sourceBindingId === 'binding:segment') {
          throw new SourceFetchError({ providerKey: input.providerKey, kind: 'unavailable',
            retryable: false, message: 'synthetic source outage' });
        }
        return healthy.fetch(input);
      },
    };
    const moduleRef = await Test.createTestingModule({ imports: [IngestionWorkerModule] })
      .overrideProvider(RegistrySourceFetcherAdapter).useValue(fetcher).compile();
    try {
      await moduleRef.init();
      const handler = moduleRef.get(ExecuteScanCommandHandler);
      const scope = { tenantId: tenantId(deterministicTestUuid('tenant-circuit-separator')),
        workspaceId: workspaceId(deterministicTestUuid('workspace-circuit-separator')) };
      const command = (binding: string, providerKey: string, job: string) => ({
        commandId: job, commandType: 'ingestion.scan.execute', schemaVersion: 1,
        correlationId: 'synthetic-correlation', causationId: 'synthetic-request',
        payload: { ...scope, scanJobId: job, interestId: 'interest-fixture', sourceBindingId: binding,
          scanPolicyId: 'policy-fixture', providerKey,
          sourceQuery: { mode: 'search' as const, query: 'synthetic query' }, retryBudget: 0 },
      });
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        await expect(handler.handle(command('binding:segment', 'source', `failed-${attempt}`)))
          .rejects.toThrow('synthetic source outage');
      }
      await expect(handler.handle(command('binding', 'segment:source', 'healthy')))
        .resolves.toMatchObject({ inserted: 2, projected: 2 });
      const cursors = moduleRef.get(InMemoryScanCursorRepository);
      expect(await cursors.findBySourceBinding({ ...scope, sourceBindingId: 'binding:segment', providerKey: 'source' })).toBeNull();
      expect(await cursors.findBySourceBinding({ ...scope, sourceBindingId: 'binding', providerKey: 'segment:source' }))
        .toMatchObject({ cursor: 'synthetic-next-cursor' });
    } finally {
      await moduleRef.close();
    }
  });
});
