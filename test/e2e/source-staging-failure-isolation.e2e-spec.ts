import { useSourceIsolationTestEnvironment } from './support/source-isolation-test-env';
import { Test } from '@nestjs/testing';
import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import { IngestionWorkerModule } from '../../apps/ingestion-worker/src/ingestion-worker.module';
import { INGESTION_EXPERIMENTAL_SOURCE_OBSERVATION_INBOX } from '../../apps/ingestion-worker/src/ingestion-worker-provider-tokens';
import { InMemoryScanCursorRepository } from '../../libs/ingestion/adapters/persistence/in-memory-scan-cursor.repository';
import { InMemorySourceItemRepository } from '../../libs/ingestion/adapters/persistence/in-memory-source-item.repository';
import { RegistrySourceFetcherAdapter } from '../../libs/ingestion/adapters/source/registry-source-fetcher.adapter';
import { ExecuteScanCommandHandler } from '../../libs/ingestion/interfaces/queue/execute-scan-command.handler';
import type { SourceFetcherPort, SourceObservationInboxPort } from '../../libs/ingestion/ports';
import { deterministicTestUuid } from './support/deterministic-test-uuid';

let restoreSourceIsolationEnvironment: (() => void) | undefined;
let isolatedFetch: jest.SpiedFunction<typeof globalThis.fetch> | undefined;
beforeEach(() => {
  restoreSourceIsolationEnvironment = useSourceIsolationTestEnvironment();
  try { isolatedFetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network in synthetic test')); }
  catch (error) { restoreSourceIsolationEnvironment(); throw error; }
});
afterEach(() => {
  try { expect(isolatedFetch).not.toHaveBeenCalled(); }
  finally {
    try { isolatedFetch?.mockRestore(); } finally { restoreSourceIsolationEnvironment?.(); }
  }
});

describe('source staging failure isolation (e2e)', () => {
  it('does not project or advance a failed source and continues another source', async () => {
    const fetcher: SourceFetcherPort = { fetch: async (request) => ({
      items: [{ externalId: `item-${request.sourceBindingId}`, canonicalUrl: 'https://example.test/fixture',
        title: 'Synthetic', body: 'Synthetic body', publishedAt: new Date('2026-12-01T00:00:00Z') }],
      nextCursor: 'synthetic-cursor',
    }) };
    const staged: string[] = [];
    const inbox: SourceObservationInboxPort = { stage: async (command) => {
      if (command.sourceBindingId === 'binding-a') throw new Error('synthetic staging failure');
      staged.push(command.sourceBindingId);
    } };
    const moduleRef = await Test.createTestingModule({ imports: [IngestionWorkerModule] })
      .overrideProvider(RegistrySourceFetcherAdapter).useValue(fetcher)
      .overrideProvider(INGESTION_EXPERIMENTAL_SOURCE_OBSERVATION_INBOX).useValue(inbox).compile();
    await moduleRef.init();
    try {
      const scope = { tenantId: tenantId(deterministicTestUuid('staging-tenant')),
        workspaceId: workspaceId(deterministicTestUuid('staging-workspace')) };
      const command = (binding: string) => ({ commandId: `job-${binding}`, commandType: 'ingestion.scan.execute',
        schemaVersion: 1, correlationId: `correlation-${binding}`, causationId: `cause-${binding}`,
        payload: { ...scope, scanJobId: `job-${binding}`, interestId: 'interest-fixture', sourceBindingId: binding,
          scanPolicyId: `policy-${binding}`, providerKey: 'fake-source',
          sourceQuery: { mode: 'search' as const, query: 'synthetic' }, retryBudget: 0 } });
      const handler = moduleRef.get(ExecuteScanCommandHandler);
      await expect(handler.handle(command('binding-a'))).rejects.toThrow('synthetic staging failure');
      await expect(handler.handle(command('binding-b'))).resolves.toMatchObject({ fetched: 1, inserted: 1, projected: 1 });
      const cursors = moduleRef.get(InMemoryScanCursorRepository);
      expect(await cursors.findBySourceBinding({ ...scope, sourceBindingId: 'binding-a', providerKey: 'fake-source' })).toBeNull();
      expect(await cursors.findBySourceBinding({ ...scope, sourceBindingId: 'binding-b', providerKey: 'fake-source' }))
        .toMatchObject({ cursor: 'synthetic-cursor' });
      expect(moduleRef.get(InMemorySourceItemRepository).all().map((item) => item.toSnapshot().externalId)).toEqual(['item-binding-b']);
      expect(staged).toEqual(['binding-b']);
    } finally { await moduleRef.close(); }
  });
});
