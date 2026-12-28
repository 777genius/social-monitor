import { Test } from '@nestjs/testing';
import { tenantId, workspaceId } from '@social-monitor/shared-kernel';

import { IngestionWorkerModule } from '../../apps/ingestion-worker/src/ingestion-worker.module';
import { InMemoryFeedItemReadRepository } from '../../libs/feed/adapters/persistence/in-memory-feed-item-read.repository';
import { InMemoryScanAttemptRepository } from '../../libs/ingestion/adapters/persistence/in-memory-scan-attempt.repository';
import { InMemoryScanCursorRepository } from '../../libs/ingestion/adapters/persistence/in-memory-scan-cursor.repository';
import { InMemorySourceItemRepository } from '../../libs/ingestion/adapters/persistence/in-memory-source-item.repository';
import { RegistrySourceFetcherAdapter } from '../../libs/ingestion/adapters/source/registry-source-fetcher.adapter';
import { ExecuteScanCommandHandler } from '../../libs/ingestion/interfaces/queue/execute-scan-command.handler';
import { SourceFetchError, type FetchSourceItemsCommand, type SourceFetcherPort } from '../../libs/ingestion/ports';
import { deterministicTestUuid } from './support/deterministic-test-uuid';

class OneUnavailableSource implements SourceFetcherPort {
  async fetch(command: FetchSourceItemsCommand) {
    if (command.sourceBindingId === 'source-unavailable') {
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

describe('source failure isolation through the ingestion worker (e2e)', () => {
  it('records a failed source while another source persists and advances independently', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [IngestionWorkerModule] })
      .overrideProvider(RegistrySourceFetcherAdapter).useValue(new OneUnavailableSource()).compile();
    await moduleRef.init();
    try {
      const handler = moduleRef.get(ExecuteScanCommandHandler);
      const attempts = moduleRef.get(InMemoryScanAttemptRepository);
      const cursors = moduleRef.get(InMemoryScanCursorRepository);
      const sourceItems = moduleRef.get(InMemorySourceItemRepository);
      const feed = moduleRef.get(InMemoryFeedItemReadRepository);
      const scope = { tenantId: tenantId(deterministicTestUuid('tenant-isolation')),
        workspaceId: workspaceId(deterministicTestUuid('workspace-isolation')) };
      const command = (binding: string, job: string) => ({
        commandId: job, commandType: 'ingestion.scan.execute', schemaVersion: 1,
        correlationId: `correlation-${job}`, causationId: `request-${job}`,
        payload: { ...scope, scanJobId: job, interestId: 'interest-fixture', sourceBindingId: binding,
          scanPolicyId: `policy-${binding}`, providerKey: 'fake-source',
          sourceQuery: { mode: 'search' as const, query: 'synthetic query' }, retryBudget: 0 },
      });
      await expect(handler.handle(command('source-unavailable', 'scan-unavailable')))
        .rejects.toThrow('synthetic provider rate limit');
      await expect(handler.handle(command('source-healthy', 'scan-healthy')))
        .resolves.toMatchObject({ fetched: 2, inserted: 2, projected: 2 });

      expect((await attempts.findByScanJob({ ...scope, scanJobId: 'scan-unavailable' }))?.toSnapshot())
        .toMatchObject({ status: 'failed', terminalFailure: true });
      expect((await attempts.findByScanJob({ ...scope, scanJobId: 'scan-healthy' }))?.toSnapshot())
        .toMatchObject({ status: 'succeeded', inserted: 2, projected: 2 });
      expect(await cursors.findBySourceBinding({ ...scope, sourceBindingId: 'source-unavailable' })).toBeNull();
      expect(await cursors.findBySourceBinding({ ...scope, sourceBindingId: 'source-healthy' }))
        .toMatchObject({ cursor: 'synthetic-next-cursor' });
      expect(sourceItems.all()).toHaveLength(2);
      expect((await feed.list({ ...scope, interestId: 'interest-fixture', limit: 10 })).items).toHaveLength(2);
    } finally {
      await moduleRef.close();
    }
  });
});
