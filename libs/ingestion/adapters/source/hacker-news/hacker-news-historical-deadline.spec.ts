import { createHistoricalDeadline, historicalDurationBudgetMs, runBeforeDeadline, searchCompleteHackerNewsWindow } from './hacker-news-historical-search';
import { collectHackerNewsScanPasses } from './hacker-news-multi-pass-collector';
import type { HackerNewsClientPort } from './hacker-news-client.port';
import { HttpHackerNewsClient } from './http-hacker-news-client';
import { HackerNewsSourceProvider } from './hacker-news-source.provider';
import { tenantId, workspaceId } from '@social-monitor/shared-kernel';

describe('historical deadline composition', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('requests draining for a complete current-day search', async () => {
    const controller = new AbortController();
    let release!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const searchStories = jest.fn((...args: Parameters<HackerNewsClientPort['searchStories']>) => {
      expect(args[0]).toBe('fixture');
      return new Promise<never[]>((resolve) => { release = () => resolve([]); markStarted(); });
    });
    const client: HackerNewsClientPort = { searchStories, searchComments: async () => [],
      getStory: async () => null, listStoryComments: async () => [], listStories: async () => [] };
    const now = new Date('2026-12-30T12:00:00.000Z');
    const provider = new HackerNewsSourceProvider(client, { now: () => now });
    const context = { tenantId: tenantId('tenant-1'), workspaceId: workspaceId('workspace-1'),
      sourceBindingId: 'binding-1', scanJobId: 'scan-1', correlationId: 'corr-1', signal: controller.signal,
      config: { targetPublishedWindow: { startInclusive: '2026-12-30T00:00:00.000Z', endExclusive: '2026-12-31T00:00:00.000Z' } } };
    const query = { mode: 'search' as const, query: 'fixture' };
    const pending = provider.scan(provider.planScan(query, context), context);
    await started;
    expect(searchStories.mock.calls[0]?.[2]).toMatchObject({ requireComplete: true, drainOnAbort: true });
    controller.abort();
    release();
    await expect(pending).rejects.toThrow();
  });


  it('rejects when cancellation wins between promise resolution and continuation', async () => {
    const controller = new AbortController();
    let resolve!: (value: string) => void;
    const request = new Promise<string>((finish) => { resolve = finish; });
    const pending = runBeforeDeadline(() => request, controller.signal);
    void request.then(() => controller.abort());
    resolve('finished');
    await expect(pending).rejects.toThrow('duration budget exhausted');
  });

  it('rejects an unavailable historical listing instead of reading the current listing', async () => {
    const client: HackerNewsClientPort = {
      searchStories: jest.fn(async () => []), searchComments: async () => [],
      getStory: async () => null, listStoryComments: async () => [], listStories: jest.fn(async () => []),
    };
    const from = new Date('2026-07-07T00:00:00Z');
    const to = new Date('2026-07-08T00:00:00Z');
    const provider = new HackerNewsSourceProvider(client, { now: () => to });
    const context = {
      tenantId: tenantId('tenant-1'), workspaceId: workspaceId('workspace-1'),
      sourceBindingId: 'binding-1', scanJobId: 'scan-1', correlationId: 'corr-1',
      config: { targetPublishedWindow: { startInclusive: from.toISOString(), endExclusive: to.toISOString() } },
    };
    const query = { mode: 'listing' as const, query: 'top' };
    await expect(provider.scan(provider.planScan(query, context), context)).rejects.toThrow('historical ranking unavailable');
    expect(client.listStories).not.toHaveBeenCalled();
    expect(client.searchStories).not.toHaveBeenCalled();
  });

  it('enforces the local budget even when the caller never cancels', () => {
    const parent = new AbortController();
    const remove = jest.spyOn(parent.signal, 'removeEventListener');
    const scope = createHistoricalDeadline(parent.signal);
    jest.advanceTimersByTime(historicalDurationBudgetMs - 1);
    expect(scope.signal.aborted).toBe(false);
    jest.advanceTimersByTime(1);
    expect(scope.signal.aborted).toBe(true);
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(jest.getTimerCount()).toBe(0);
    scope.dispose();
  });

  it('honours earlier caller cancellation and disposes its own timer', () => {
    const parent = new AbortController();
    const scope = createHistoricalDeadline(parent.signal);
    parent.abort('caller cancelled');
    expect(scope.signal.aborted).toBe(true);
    expect(scope.signal.reason).toBe('caller cancelled');
    expect(jest.getTimerCount()).toBe(0);
    scope.dispose();
  });

  it('handles an already aborted parent without retaining a timer', () => {
    const parent = AbortSignal.abort('already cancelled');
    const scope = createHistoricalDeadline(parent);
    expect(scope.signal.aborted).toBe(true);
    expect(scope.signal.reason).toBe('already cancelled');
    expect(jest.getTimerCount()).toBe(0);
    scope.dispose();
  });

  it.each(['success', 'failure'])('removes the caller listener and timer after %s', async (outcome) => {
    const parent = new AbortController();
    const remove = jest.spyOn(parent.signal, 'removeEventListener');
    let usedSignal: AbortSignal | undefined;
    const fetchPage = jest.fn(async (_url: string, signal?: AbortSignal) => {
      usedSignal = signal;
      if (outcome === 'failure') throw new Error('provider failed');
      return { hits: [], nbHits: 0, nbPages: 0, page: 0, exhaustiveNbHits: true };
    });
    const pending = searchCompleteHackerNewsWindow(new URL('https://example.test'),
      new Date('2026-11-29T00:00:00Z'), new Date('2026-11-29T00:00:01Z'), fetchPage, parent.signal);
    if (outcome === 'failure') await expect(pending).rejects.toThrow('provider failed');
    else await expect(pending).resolves.toEqual([]);
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(jest.getTimerCount()).toBe(0);
    parent.abort();
    expect(usedSignal?.aborted).toBe(false);
  });

  it('aborts a direct historical search at the local limit with a live external signal', async () => {
    const parent = new AbortController();
    const fetchPage = jest.fn((_url: string, signal?: AbortSignal) => new Promise<never>((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
    const pending = searchCompleteHackerNewsWindow(new URL('https://example.test'),
      new Date('2026-11-29T00:00:00Z'), new Date('2026-11-29T00:00:01Z'), fetchPage, parent.signal);
    const checked = expect(pending).rejects.toThrow('duration budget exhausted');
    jest.advanceTimersByTime(historicalDurationBudgetMs);
    await checked;
    expect(parent.signal.aborted).toBe(false);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('returns on the deadline even if the injected fetch ignores cancellation', async () => {
    const parent = new AbortController();
    const fetchPage = jest.fn(() => new Promise<never>(() => {}));
    const pending = searchCompleteHackerNewsWindow(new URL('https://example.test'),
      new Date('2026-11-29T00:00:00Z'), new Date('2026-11-29T00:00:01Z'), fetchPage, parent.signal);
    const checked = expect(pending).rejects.toThrow('duration budget exhausted');
    jest.advanceTimersByTime(historicalDurationBudgetMs);
    await checked;
    expect(jest.getTimerCount()).toBe(0);
  });

  it('consumes a fetch rejection when cancellation happens synchronously', async () => {
    const parent = new AbortController();
    const fetchPage = jest.fn(() => {
      parent.abort();
      return Promise.reject(new Error('provider rejected'));
    });
    await expect(searchCompleteHackerNewsWindow(new URL('https://example.test'),
      new Date('2026-11-29T00:00:00Z'), new Date('2026-11-29T00:00:01Z'), fetchPage, parent.signal))
      .rejects.toThrow('duration budget exhausted');
    expect(jest.getTimerCount()).toBe(0);
  });

  it('keeps a single scan-wide local limit when an external signal is supplied', async () => {
    const parent = new AbortController();
    const remove = jest.spyOn(parent.signal, 'removeEventListener');
    const deadlines: AbortSignal[] = [];
    const client: HackerNewsClientPort = {
      searchStories: async (_query, _limit, options) => {
        if (options?.deadline !== undefined) deadlines.push(options.deadline);
        jest.advanceTimersByTime(deadlines.length === 1 ? 119_000 : 1_000);
        return [];
      },
      searchComments: async () => [],
      getStory: async () => null,
      listStoryComments: async () => [],
      listStories: async () => [],
    };
    const from = new Date('2026-07-07T00:00:00Z');
    const to = new Date('2026-07-08T00:00:00Z');
    const pending = collectHackerNewsScanPasses(client, { now: () => to }, {
      plan: { query: { mode: 'search', query: 'topic' }, maxItems: 10 },
      passes: [
        { mode: 'search', target: 'story', query: 'first' },
        { mode: 'search', target: 'story', query: 'second' },
      ],
      maxItemAgeHours: undefined,
      searchOptions: { from, to, requireComplete: true, deadline: parent.signal },
      recencyFilterHours: undefined,
      fallbackIncludeComments: false,
      fallbackMaxCommentedStories: undefined,
      fallbackMaxCommentsPerPost: undefined,
      fallbackCommentDepth: 0,
      targetWindow: { startInclusive: from, endExclusive: to },
    });
    await expect(pending).rejects.toThrow('duration budget exhausted');
    expect(deadlines).toHaveLength(2);
    expect(deadlines[0]).toBe(deadlines[1]);
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(jest.getTimerCount()).toBe(0);
  });

  it('bounds a scan even when its custom search client never settles', async () => {
    const client: HackerNewsClientPort = {
      searchStories: jest.fn(() => new Promise<never>(() => {})),
      searchComments: async () => [], getStory: async () => null,
      listStoryComments: async () => [], listStories: async () => [],
    };
    const from = new Date('2026-07-07T00:00:00Z');
    const to = new Date('2026-07-08T00:00:00Z');
    const pending = collectHackerNewsScanPasses(client, { now: () => to }, {
      plan: { query: { mode: 'search', query: 'topic' }, maxItems: 10 },
      passes: [{ mode: 'search', target: 'story', query: 'first' }],
      maxItemAgeHours: undefined, searchOptions: { from, to, requireComplete: true },
      recencyFilterHours: undefined, fallbackIncludeComments: false,
      fallbackMaxCommentedStories: undefined, fallbackMaxCommentsPerPost: undefined,
      fallbackCommentDepth: 0, targetWindow: { startInclusive: from, endExclusive: to },
    });
    const checked = expect(pending).rejects.toThrow('duration budget exhausted');
    jest.advanceTimersByTime(historicalDurationBudgetMs);
    await checked;
    expect(jest.getTimerCount()).toBe(0);
  });

  it('bounds multi-pass comment enrichment and does not start the next story', async () => {
    const from = new Date('2026-07-07T00:00:00Z');
    const to = new Date('2026-07-08T00:00:00Z');
    const captured: AbortSignal[] = [];
    const comments = jest.fn((request: { readonly deadline?: AbortSignal }) => {
      if (request.deadline !== undefined) captured.push(request.deadline);
      return new Promise<never>(() => {});
    });
    const client: HackerNewsClientPort = {
      searchStories: async () => [
        { id: 1, title: 'First', time: from.getTime() / 1000 },
        { id: 2, title: 'Second', time: from.getTime() / 1000 },
      ],
      searchComments: async () => [], getStory: async () => null,
      listStoryComments: comments, listStories: async () => [],
    };
    const pending = collectHackerNewsScanPasses(client, { now: () => to }, {
      plan: { query: { mode: 'search', query: 'topic' }, maxItems: 10 },
      passes: [{ mode: 'search', target: 'story', query: 'first' }],
      maxItemAgeHours: undefined, searchOptions: { from, to, requireComplete: true },
      recencyFilterHours: undefined, fallbackIncludeComments: true,
      fallbackMaxCommentedStories: undefined, fallbackMaxCommentsPerPost: undefined,
      fallbackCommentDepth: 0, targetWindow: { startInclusive: from, endExclusive: to },
    });
    for (let i = 0; i < 8 && captured.length === 0; i += 1) await Promise.resolve();
    expect(captured).toHaveLength(1);
    const checked = expect(pending).rejects.toThrow('duration budget exhausted');
    jest.advanceTimersByTime(historicalDurationBudgetMs);
    await checked;
    expect(captured[0]?.aborted).toBe(true);
    expect(comments).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('bounds single-pass comment enrichment and passes the scan signal', async () => {
    const captured: AbortSignal[] = [];
    const from = new Date('2026-07-07T00:00:00Z');
    const to = new Date('2026-07-08T00:00:00Z');
    const client: HackerNewsClientPort = {
      searchStories: async () => [{ id: 1, title: 'Synthetic story', time: from.getTime() / 1000 }],
      searchComments: async () => [], getStory: async () => null,
      listStoryComments: (request) => {
        if (request.deadline !== undefined) captured.push(request.deadline);
        return new Promise<never>(() => {});
      },
      listStories: async () => [],
    };
    const provider = new HackerNewsSourceProvider(client, { now: () => to });
    const context = {
      tenantId: tenantId('tenant-1'), workspaceId: workspaceId('workspace-1'),
      sourceBindingId: 'binding-1', scanJobId: 'scan-1', correlationId: 'corr-1',
      config: { targetPublishedWindow: { startInclusive: from.toISOString(), endExclusive: to.toISOString() },
        includeComments: true },
    };
    const query = { mode: 'search' as const, query: 'synthetic' };
    const pending = provider.scan(provider.planScan(query, context), context);
    for (let i = 0; i < 8 && captured.length === 0; i += 1) await Promise.resolve();
    expect(captured).toHaveLength(1);
    const checked = expect(pending).rejects.toThrow('duration budget exhausted');
    jest.advanceTimersByTime(historicalDurationBudgetMs);
    await checked;
    expect(captured[0]?.aborted).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('propagates cancellation to the Firebase child request and stops traversal', async () => {
    const oldFetch = globalThis.fetch;
    const controller = new AbortController();
    let calls = 0;
    globalThis.fetch = jest.fn(async (_url: string, options?: RequestInit) => {
      calls += 1;
      if (calls === 1) return { ok: true, json: async () => ({ id: 1, type: 'story', kids: [2, 3] }) } as Response;
      return new Promise<Response>((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    }) as unknown as typeof fetch;
    try {
      const client = new HttpHackerNewsClient();
      const pending = client.listStoryComments({ storyId: 1, limit: 10, depth: 2, deadline: controller.signal });
      const checked = expect(pending).rejects.toThrow('aborted');
      for (let i = 0; i < 8 && calls < 2; i += 1) await Promise.resolve();
      expect(calls).toBe(2);
      controller.abort();
      await checked;
      expect(calls).toBe(2);
    } finally {
      globalThis.fetch = oldFetch;
    }
  });
});
