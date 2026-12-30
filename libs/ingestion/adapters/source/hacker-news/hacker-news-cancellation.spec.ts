import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import type { HackerNewsClientPort, HackerNewsStory } from './hacker-news-client.port';
import { HttpHackerNewsClient } from './http-hacker-news-client';
import { HackerNewsSourceProvider } from './hacker-news-source.provider';

const scope = { tenantId: tenantId('tenant-fixture'), workspaceId: workspaceId('workspace-fixture'),
  sourceBindingId: 'binding', scanJobId: 'scan', correlationId: 'fixture' };
const clock = { now: () => new Date('2026-12-29T12:00:00Z') };

it('waits for all in-flight listing HTTP requests after cancellation', async () => {
  const controller = new AbortController();
  let release!: (response: Response) => void;
  let count = 0, allStarted!: () => void;
  const started = new Promise<void>((resolve) => { allStarted = resolve; });
  const mock = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith('/topstories.json')) return new Response(JSON.stringify([1, 2]), { status: 200 });
    count++;
    if (count === 2) allStarted();
    if (url.endsWith('/item/1.json')) {
      return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort',
        () => reject(new Error('Synthetic abort')), { once: true }));
    }
    return new Promise<Response>((resolve) => { release = resolve; });
  });
  const provider = new HackerNewsSourceProvider(new HttpHackerNewsClient(), clock);
  const context = { ...scope, signal: controller.signal };
  const query = { mode: 'listing' as const, query: 'top' };
  let settled = false;
  const pending = provider.scan(provider.planScan(query, context), context).then(() => { settled = true; },
    (error: unknown) => { settled = true; throw error; });
  const rejected = expect(pending).rejects.toThrow();
  try {
    await started;
    controller.abort();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
  } finally {
    release(new Response(JSON.stringify({ id: 2, type: 'story', title: 'Synthetic', time: 1798545600 }), { status: 200 }));
    await rejected;
    mock.mockRestore();
  }
});

it('does not return partial success or start another HN pass after cancellation', async () => {
  const controller = new AbortController();
  let release!: (items: readonly HackerNewsStory[]) => void;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const calls: string[] = [];
  const client: HackerNewsClientPort = {
    async searchStories(query, _limit, options) {
      calls.push(query);
      expect(options?.deadline).toBe(controller.signal);
      if (query === 'second') {
        markStarted();
        return new Promise((resolve) => { release = resolve; });
      }
      return [];
    },
    async searchComments() { return []; }, async listStories() { return []; },
    async getStory() { return null; }, async listStoryComments() { return []; },
  };
  const provider = new HackerNewsSourceProvider(client, clock);
  const context = { ...scope, signal: controller.signal, config: { scanPasses: [
    { mode: 'search', target: 'story', query: 'first' },
    { mode: 'search', target: 'story', query: 'second' },
    { mode: 'search', target: 'story', query: 'third' },
  ] } };
  const query = { mode: 'search' as const, query: 'synthetic' };
  let settled = false;
  const pending = provider.scan(provider.planScan(query, context), context).then(() => { settled = true; },
    (error: unknown) => { settled = true; throw error; });
  const rejected = expect(pending).rejects.toThrow();
  try {
    await started;
    controller.abort();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
  } finally { release([]); await rejected; }
  expect(calls).toEqual(['first', 'second']);
});

it('drains an uncooperative comment read before failing a cancelled scan', async () => {
  const controller = new AbortController();
  let release!: (items: readonly HackerNewsStory[]) => void;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const client: HackerNewsClientPort = {
    async searchStories() { return [{ id: 1, kind: 'story', title: 'Synthetic', time: 1798545600 }]; },
    async searchComments() { return []; }, async listStories() { return []; }, async getStory() { return null; },
    async listStoryComments(request) {
      expect(request.deadline).toBe(controller.signal);
      markStarted();
      return new Promise((resolve) => { release = resolve; });
    },
  };
  const provider = new HackerNewsSourceProvider(client, clock);
  const context = { ...scope, signal: controller.signal, config: { includeComments: true } };
  const query = { mode: 'search' as const, query: 'synthetic' };
  let settled = false;
  const pending = provider.scan(provider.planScan(query, context), context).then(() => { settled = true; },
    (error: unknown) => { settled = true; throw error; });
  const rejected = expect(pending).rejects.toThrow();
  try {
    await started;
    controller.abort();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
  } finally { release([]); await rejected; }
});

it('drains an uncooperative comment-parent lookup after cancellation', async () => {
  const controller = new AbortController();
  let release!: (item: HackerNewsStory | null) => void;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const client: HackerNewsClientPort = {
    async searchStories() { return []; }, async listStories() { return []; }, async listStoryComments() { return []; },
    async searchComments() { return [{ id: 2, kind: 'comment', parentId: 1, time: 1798545600, text: 'Synthetic' }]; },
    async getStory(_id, deadline) {
      expect(deadline).toBe(controller.signal);
      markStarted();
      return new Promise((resolve) => { release = resolve; });
    },
  };
  const provider = new HackerNewsSourceProvider(client, clock);
  const context = { ...scope, signal: controller.signal,
    config: { scanPasses: [{ mode: 'search', target: 'comment', query: 'synthetic' }] } };
  const query = { mode: 'search' as const, query: 'synthetic' };
  let settled = false;
  const pending = provider.scan(provider.planScan(query, context), context).then(() => { settled = true; },
    (error: unknown) => { settled = true; throw error; });
  const rejected = expect(pending).rejects.toThrow();
  try {
    await started;
    controller.abort();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
  } finally { release(null); await rejected; }
});
