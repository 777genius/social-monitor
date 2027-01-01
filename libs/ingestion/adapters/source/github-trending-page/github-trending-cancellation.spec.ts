import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import { HttpGitHubTrendingPageClient } from './http-github-trending-page-client';
import { GitHubTrendingPageSourceProvider } from './github-trending-page-source.provider';
import type { GitHubTrendingPageClientPort, GitHubTrendingPageRepository } from './github-trending-page-client.port';

it('propagates GitHub Trending cancellation to the HTTP request', async () => {
  const controller = new AbortController();
  let signal: AbortSignal | undefined;
  const mock = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    signal = init?.signal ?? undefined;
    return new Promise<Response>((_resolve, reject) => signal?.addEventListener('abort',
      () => reject(new Error('Synthetic abort')), { once: true }));
  });
  try {
    const pending = new HttpGitHubTrendingPageClient().listTrendingRepositories({ window: 'daily', limit: 1,
      signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toThrow('Synthetic abort');
    expect(signal?.aborted).toBe(true);
  } finally { mock.mockRestore(); }
});

it('waits for every in-flight language read before returning a cancelled outcome', async () => {
  const controller = new AbortController();
  let release!: (items: readonly GitHubTrendingPageRepository[]) => void;
  let started!: () => void;
  const bothStarted = new Promise<void>((resolve) => { started = resolve; });
  let count = 0;
  const client: GitHubTrendingPageClientPort = { async listTrendingRepositories(query) {
    expect(query.signal).toBe(controller.signal);
    count++;
    if (count === 2) started();
    if (query.language === 'python') {
      return new Promise((_resolve, reject) => query.signal?.addEventListener('abort',
        () => reject(new Error('Synthetic abort')), { once: true }));
    }
    return new Promise((resolve) => { release = resolve; });
  } };
  const provider = new GitHubTrendingPageSourceProvider(client, { now: () => new Date('2026-12-29T12:00:00Z') });
  const context = { tenantId: tenantId('tenant-fixture'), workspaceId: workspaceId('workspace-fixture'),
    sourceBindingId: 'binding', scanJobId: 'scan', correlationId: 'fixture', signal: controller.signal,
    config: { languages: ['python', 'rust'] } };
  const query = { mode: 'listing' as const, query: 'daily' };
  let settled = false;
  const pending = provider.scan(provider.planScan(query, context), context).then(() => { settled = true; },
    (error: unknown) => { settled = true; throw error; });
  const failed = expect(pending).rejects.toThrow();
  try {
    await bothStarted;
    controller.abort();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
  } finally { release([]); }
  await failed;
});
