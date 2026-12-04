import { Test } from '@nestjs/testing';
import { InMemoryFeedItemReadRepository } from '@social-monitor/feed/adapters/persistence/in-memory-feed-item-read.repository';
import { InMemoryScanLeaseAdapter } from '@social-monitor/ingestion/adapters/lease/in-memory-scan-lease.adapter';
import { InMemoryScanAttemptRepository } from '@social-monitor/ingestion/adapters/persistence/in-memory-scan-attempt.repository';
import { InMemoryScanCursorRepository } from '@social-monitor/ingestion/adapters/persistence/in-memory-scan-cursor.repository';
import { InMemorySourceItemRepository } from '@social-monitor/ingestion/adapters/persistence/in-memory-source-item.repository';
import { InMemorySourceProviderRegistry } from '@social-monitor/ingestion/adapters/source/in-memory-source-provider.registry';
import { HttpRssClient } from '@social-monitor/ingestion/adapters/source/rss/http-rss-client';
import { RssSourceProvider } from '@social-monitor/ingestion/adapters/source/rss/rss-source.provider';
import { ExecuteScanCommandHandler } from '@social-monitor/ingestion/interfaces/queue/execute-scan-command.handler';
import type { ContentHttpRequest, ContentHttpResponse } from '@social-monitor/ingestion/adapters/http/guarded-content-http';
import { tenantId, workspaceId } from '@social-monitor/shared-kernel';

import { IngestionWorkerModule } from '../../apps/ingestion-worker/src/ingestion-worker.module';
import {
  INGESTION_SCAN_QUEUE_DRAIN_LOOP_OPTIONS,
  INGESTION_SCAN_SCHEDULER_LOOP_OPTIONS,
} from '../../apps/ingestion-worker/src/ingestion-worker-provider-tokens';
import { deterministicTestUuid } from './support/deterministic-test-uuid';

jest.setTimeout(120_000);

describe('RSS continuation through a restarted Nest ingestion worker', () => {
  it('persists the tail checkpoint before using validators and does not refetch a replayed command', async () => {
    const tenant = tenantId(deterministicTestUuid('rss-tail-tenant'));
    const workspace = workspaceId(deterministicTestUuid('rss-tail-workspace'));
    const attempts = new InMemoryScanAttemptRepository();
    const sources = new InMemorySourceItemRepository();
    const cursors = new InMemoryScanCursorRepository();
    const leases = new InMemoryScanLeaseAdapter();
    const feed = new InMemoryFeedItemReadRepository();
    const requests: ContentHttpRequest[] = [];
    const document = [
      '<rss version="2.0"><channel>',
      '<item><guid>first</guid><link>https://example.test/first</link>',
      '<title>First synthetic item</title><description>First fixture body.</description>',
      '<pubDate>Thu, 03 Dec 2026 12:00:00 GMT</pubDate></item>',
      '<item><guid>second</guid><link>https://example.test/second</link>',
      '<title>Second synthetic item</title><description>Second fixture body.</description>',
      '<pubDate>Thu, 03 Dec 2026 11:00:00 GMT</pubDate></item>',
      '</channel></rss>',
    ].join('');
    const get = async (input: ContentHttpRequest): Promise<ContentHttpResponse> => {
      requests.push(input);
      return {
        status: input.headers['if-none-match'] === '"fixture-v1"' ? 304 : 200,
        headers: new Headers({ etag: '"fixture-v1"' }),
        finalUrl: input.url,
        body: input.headers['if-none-match'] === '"fixture-v1"' ? '' : document,
      };
    };

    // Each invocation has a new provider/client and Nest worker. Only the
    // repositories survive, so continuation cannot depend on provider memory.
    // This proves the native worker path with test storage, not PostgreSQL durability.
    const run = async (job: string) => {
      const registry = new InMemorySourceProviderRegistry(
        [new RssSourceProvider(new HttpRssClient(10_000, get))], [],
      );
      const worker = await Test.createTestingModule({ imports: [IngestionWorkerModule] })
        .overrideProvider(InMemorySourceProviderRegistry).useValue(registry)
        .overrideProvider(InMemoryScanAttemptRepository).useValue(attempts)
        .overrideProvider(InMemorySourceItemRepository).useValue(sources)
        .overrideProvider(InMemoryScanCursorRepository).useValue(cursors)
        .overrideProvider(InMemoryScanLeaseAdapter).useValue(leases)
        .overrideProvider(InMemoryFeedItemReadRepository).useValue(feed)
        .overrideProvider(INGESTION_SCAN_QUEUE_DRAIN_LOOP_OPTIONS)
        .useValue({ enabled: false, intervalMs: 60_000, limit: 1, runOnStart: false })
        .overrideProvider(INGESTION_SCAN_SCHEDULER_LOOP_OPTIONS)
        .useValue({ enabled: false, intervalMs: 60_000, limit: 1, runOnStart: false })
        .compile();
      try {
        await worker.init();
        return await worker.get(ExecuteScanCommandHandler).handle({
          commandId: job,
          commandType: 'ingestion.scan.execute',
          schemaVersion: 1,
          correlationId: 'rss-tail-fixture',
          causationId: job,
          payload: {
            tenantId: tenant,
            workspaceId: workspace,
            scanJobId: job,
            interestId: 'rss-tail-interest',
            sourceBindingId: 'rss-tail-binding',
            scanPolicyId: 'rss-tail-policy',
            providerKey: 'rss',
            sourceQuery: {
              mode: 'url',
              query: 'https://example.test/feed.xml',
              parameters: { maxItems: 1 },
            },
          },
        });
      } finally {
        await worker.close();
      }
    };

    const first = await run('rss-tail-first');
    expect(first).toMatchObject({ fetched: 1, inserted: 1, projected: 1 });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.headers['if-none-match']).toBeUndefined();

    const second = await run('rss-tail-second');
    expect(second).toMatchObject({ fetched: 1, inserted: 1, projected: 1 });
    expect(requests).toHaveLength(2);
    expect(requests[1]?.headers['if-none-match']).toBeUndefined();
    expect(sources.all()).toHaveLength(2);
    const retained = await feed.list({
      tenantId: tenant, workspaceId: workspace, interestId: 'rss-tail-interest', limit: 10,
    });
    expect(retained.items).toHaveLength(2);

    const replay = await run('rss-tail-second');
    expect(replay).toMatchObject({ fetched: 1, inserted: 1, projected: 1 });
    expect(requests).toHaveLength(2);
    expect(sources.all()).toHaveLength(2);

    const unchanged = await run('rss-tail-third');
    expect(unchanged).toMatchObject({ fetched: 0, inserted: 0, projected: 0 });
    expect(requests).toHaveLength(3);
    expect(requests[2]?.headers['if-none-match']).toBe('"fixture-v1"');
    expect(sources.all()).toHaveLength(2);
    expect((await feed.list({
      tenantId: tenant, workspaceId: workspace, interestId: 'rss-tail-interest', limit: 10,
    })).items).toEqual(retained.items);
    expect((await attempts.findByScanJob({
      tenantId: tenant, workspaceId: workspace, scanJobId: 'rss-tail-third',
    }))?.toSnapshot()).toMatchObject({ status: 'succeeded', fetched: 0 });
  });
});
