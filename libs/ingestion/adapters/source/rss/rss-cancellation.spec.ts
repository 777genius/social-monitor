import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import type { guardedContentGet } from '../../http/guarded-content-http';
import { HttpRssClient } from './http-rss-client';
import type { RssClientPort } from './rss-client.port';
import { RssSourceProvider } from './rss-source.provider';

it('propagates RSS cancellation to the guarded HTTP request', async () => {
  const controller = new AbortController();
  let signal: AbortSignal | undefined;
  const get: typeof guardedContentGet = async (request) => {
    signal = request.signal;
    return new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new Error('Synthetic abort')), { once: true });
    });
  };
  const pending = new HttpRssClient(10_000, get).readFeed('https://example.test/feed', 1, { signal: controller.signal });
  controller.abort();
  await expect(pending).rejects.toThrow('Synthetic abort');
  expect(signal?.aborted).toBe(true);
});

it('does not report partial success after cancelling a multi-feed scan', async () => {
  const controller = new AbortController();
  let observedSecond!: () => void;
  const secondStarted = new Promise<void>((resolve) => { observedSecond = resolve; });
  const client: RssClientPort = { async readFeed(url, _limit, options) {
    expect(options?.signal).toBe(controller.signal);
    if (url.includes('second')) {
      observedSecond();
      return new Promise((_resolve, reject) => options?.signal?.addEventListener('abort',
        () => reject(new Error('Synthetic abort')), { once: true }));
    }
    return { items: [{ guid: 'fixture', title: 'Synthetic', publishedAt: new Date('2026-12-29T10:00:00Z') }] };
  } };
  const provider = new RssSourceProvider(client);
  const context = { tenantId: tenantId('tenant-fixture'), workspaceId: workspaceId('workspace-fixture'),
    sourceBindingId: 'binding', scanJobId: 'scan', correlationId: 'fixture', signal: controller.signal,
    config: { feedUrls: ['https://example.test/second'] } };
  const query = { mode: 'url' as const, query: 'https://example.test/first' };
  const pending = provider.scan(provider.planScan(query, context), context);
  const failed = expect(pending).rejects.toThrow();
  await secondStarted;
  controller.abort();
  await failed;
});
