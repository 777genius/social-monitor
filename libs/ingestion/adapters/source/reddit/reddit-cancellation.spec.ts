import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import type { RedditClientPort } from './reddit-client.port';
import { HttpRedditClient } from './http-reddit-client';
import { RedditSourceProvider } from './reddit-source.provider';

it('cancels an in-flight Reddit HTTP request', async () => {
  const controller = new AbortController();
  let observed: AbortSignal | undefined;
  const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    observed = init?.signal ?? undefined;
    return new Promise<Response>((_resolve, reject) => {
      observed?.addEventListener('abort', () => reject(new Error('Synthetic abort')), { once: true });
    });
  });
  try {
    const pending = new HttpRedditClient().searchPosts({ accessToken: 'fixture', query: 'synthetic',
      limit: 1, signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toThrow('Synthetic abort');
    expect(observed?.aborted).toBe(true);
  } finally { fetchMock.mockRestore(); }
});

it('does not treat cancelled Reddit passes as a successful partial scan', async () => {
  const controller = new AbortController();
  const calls: string[] = [];
  const client: RedditClientPort = {
    async listSubredditPosts(request) {
      calls.push(request.subreddit);
      if (request.subreddit === 'second') {
        expect(request.signal).toBe(controller.signal);
        controller.abort();
        throw new Error('Synthetic abort');
      }
      return { posts: [{ id: 'synthetic', title: 'Synthetic', createdUtc: 1783429200, subreddit: request.subreddit }] };
    },
    async searchPosts() { return { posts: [] }; },
    async listPostComments() { return { comments: [] }; },
  };
  const provider = new RedditSourceProvider(client, { async getAccessToken() { return 'fixture'; } });
  const context = { tenantId: tenantId('tenant-fixture'), workspaceId: workspaceId('workspace-fixture'),
    sourceBindingId: 'binding', scanJobId: 'scan', correlationId: 'fixture', signal: controller.signal,
    config: { scanPasses: [
      { mode: 'listing', subreddit: 'first', listing: 'new' },
      { mode: 'listing', subreddit: 'second', listing: 'new' },
      { mode: 'listing', subreddit: 'third', listing: 'new' },
    ] } };
  await expect(provider.scan(provider.planScan({ mode: 'search', query: 'synthetic' }, context), context)).rejects.toThrow();
  expect(calls).toEqual(['first', 'second']);
});

it('does not turn cancelled comment retrieval into a warning or continue to another post', async () => {
  const controller = new AbortController();
  let comments = 0;
  const client: RedditClientPort = {
    async listSubredditPosts() { return { posts: [] }; },
    async searchPosts() { return { posts: [
      { id: 'first', title: 'First', createdUtc: 1783429200, subreddit: 'fixture' },
      { id: 'second', title: 'Second', createdUtc: 1783429200, subreddit: 'fixture' },
    ] }; },
    async listPostComments(request) {
      comments++;
      expect(request.signal).toBe(controller.signal);
      controller.abort();
      throw new Error('Synthetic abort');
    },
  };
  const provider = new RedditSourceProvider(client, { async getAccessToken() { return 'fixture'; } });
  const context = { tenantId: tenantId('tenant-fixture'), workspaceId: workspaceId('workspace-fixture'),
    sourceBindingId: 'binding', scanJobId: 'scan', correlationId: 'fixture', signal: controller.signal,
    config: { includeComments: true } };
  await expect(provider.scan(provider.planScan({ mode: 'search', query: 'synthetic' }, context), context)).rejects.toThrow();
  expect(comments).toBe(1);
});

it('keeps a second Reddit binding working when a shared token wait is cancelled', async () => {
  const controller = new AbortController();
  let releaseToken!: (value: string) => void;
  const token = new Promise<string>((resolve) => { releaseToken = resolve; });
  const queries: string[] = [];
  const client: RedditClientPort = {
    async listSubredditPosts() { return { posts: [] }; },
    async searchPosts(request) { queries.push(request.query); return { posts: [] }; },
    async listPostComments() { return { comments: [] }; },
  };
  const provider = new RedditSourceProvider(client, { async getAccessToken() { return token; } });
  const base = { tenantId: tenantId('tenant-fixture'), workspaceId: workspaceId('workspace-fixture'),
    sourceBindingId: 'first', scanJobId: 'first-scan', correlationId: 'fixture' };
  const first = { ...base, signal: controller.signal };
  const second = { ...base, sourceBindingId: 'second', scanJobId: 'second-scan' };
  const firstRun = provider.scan(provider.planScan({ mode: 'search', query: 'first' }, first), first);
  const rejected = expect(firstRun).rejects.toThrow();
  const secondRun = provider.scan(provider.planScan({ mode: 'search', query: 'second' }, second), second);
  controller.abort();
  releaseToken('fixture');
  await rejected;
  await expect(secondRun).resolves.toMatchObject({ items: [] });
  expect(queries).toEqual(['second']);
});
