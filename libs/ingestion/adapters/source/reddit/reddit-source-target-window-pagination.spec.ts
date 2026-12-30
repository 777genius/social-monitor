import { tenantId, workspaceId } from "@social-monitor/shared-kernel";

import type {
  SourceProviderScanContext,
  SourceRuntimeConfig,
} from "../../../ports";
import type {
  RedditClientPort,
  RedditCommentPage,
  RedditListingPage,
  RedditListSubredditPostsRequest,
  RedditSearchPostsRequest,
} from "./reddit-client.port";
import { RedditSourceProvider } from "./reddit-source.provider";
import { buildSourceFetchTelemetry } from '../source-fetch-result-assembly';
import { successfulScanCollectionExecutionMetadata } from '../../../features/execute-scan/scan-collection-execution-metadata';
import type { RedditTokenProviderPort } from "./reddit-token-provider.port";

describe("RedditSourceProvider target window pagination", () => {
  it('reaches older Reddit posts without increasing the configured output limit', async () => {
    const newer = Array.from({ length: 100 }, (_, i) => redditPost({ id: `newer${i}`,
      createdUtc: Date.parse('2026-12-21T12:00:00Z') / 1000 }));
    const targets = ['target1', 'target2', 'target3'].map(id => redditPost({ id,
      createdUtc: Date.parse('2026-12-19T12:00:00Z') / 1000 }));
    const client = new CapturingRedditClient(new Map());
    jest.spyOn(client, 'listSubredditPosts').mockImplementation(async request => {
      if (request.listing === 'new') return { posts: [] };
      const start = request.after === undefined ? 0 : Number(request.after);
      const posts = [...newer, ...targets];
      const end = start + request.limit;
      return { posts: posts.slice(start, end), ...(end < posts.length ? { after: String(end) } : {}) };
    });
    const provider = new RedditSourceProvider(client, new StaticTokenProvider());
    const context = scanContext({ maxItems: 4, redditHistoricalBestEffort: true,
      targetPublishedWindow: { startInclusive: '2026-12-19T00:00:00.000Z', endExclusive: '2026-12-20T00:00:00.000Z', observedAt: '2026-12-28T00:00:00.000Z' },
      scanPasses: [{ mode: 'listing', subreddit: 'ClaudeAI', listing: 'top', maxItems: 2 }] });
    const result = await provider.scan(provider.planScan({ mode: 'search', query: 'ClaudeAI top' }, context), context);
    expect(client.listSubredditPosts).toHaveBeenCalledWith(expect.objectContaining({ listing: 'top', limit: 100 }));
    expect(result.items.map(item => item.externalId).sort()).toEqual(['reddit:t3_target1', 'reddit:t3_target2']);
    expect(result.collection).toEqual({ complete: false, backfillPending: true });
  });
  it('uses the same bounded page size for historical search', async () => {
    const client = new CapturingRedditClient(new Map());
    const provider = new RedditSourceProvider(client, new StaticTokenProvider());
    const context = scanContext({ maxItems: 4, redditHistoricalBestEffort: true,
      targetPublishedWindow: { startInclusive: '2026-12-19T00:00:00.000Z', endExclusive: '2026-12-20T00:00:00.000Z', observedAt: '2026-12-28T00:00:00.000Z' },
      scanPasses: [{ mode: 'search', query: 'ClaudeAI', maxItems: 2 }] });
    await provider.scan(provider.planScan({ mode: 'search', query: 'ClaudeAI' }, context), context);
    expect(client.searchRequests).toEqual([expect.objectContaining({ limit: 100, sort: 'new', time: 'month' })]);
  });
  it('collects bounded historical month/new pages, filtering UTC and deduplicating across lanes', async () => {
    const target = redditPost({ id: 'target', createdUtc: Date.parse('2026-12-19T12:00:00Z') / 1000 });
    const client = new CapturingRedditClient(new Map([
      ['ClaudeAI:top:month|after:', { after: 'next', posts: [redditPost({ id: 'newer', createdUtc: Date.parse('2026-12-21T12:00:00Z') / 1000 })] }],
      ['ClaudeAI:top:month|after:next', { posts: [target] }],
      ['ClaudeAI:new:|after:', { posts: [target] }],
    ]));
    const comments = jest.spyOn(client, 'listPostComments');
    const provider = new RedditSourceProvider(client, new StaticTokenProvider());
    const context = scanContext({ maxItems: 4, redditHistoricalBestEffort: true, includeComments: true,
      targetPublishedWindow: { startInclusive: '2026-12-19T00:00:00.000Z', endExclusive: '2026-12-20T00:00:00.000Z', observedAt: '2026-12-28T00:00:00.000Z' },
      scanPasses: [{ mode: 'listing', subreddit: 'ClaudeAI', listing: 'top', topTime: 'day', maxItems: 2, includeComments: true }] });
    const result = await provider.scan(provider.planScan({ mode: 'search', query: 'ClaudeAI top' }, context), context);
    expect(client.listingRequests.map(request => [request.listing, request.topTime, request.after])).toEqual([
      ['top', 'month', undefined], ['top', 'month', 'next'], ['new', undefined, undefined],
    ]);
    expect(result.items.map(item => item.externalId)).toEqual(['reddit:t3_target']);
    expect(comments).not.toHaveBeenCalled();
    expect(result.collection).toEqual({ complete: false, backfillPending: true });
  });
  it('continues past a duplicate-only historical page and finds later new items', async () => {
    const stamp = Date.parse('2026-12-19T12:00:00Z') / 1000;
    const client = new CapturingRedditClient(new Map([
      ['ClaudeAI:top:month|after:', { posts: [redditPost({ id: 'first', createdUtc: stamp })] }],
      ['ClaudeAI:new:|after:', { after: 'next', posts: [redditPost({ id: 'first', createdUtc: stamp })] }],
      ['ClaudeAI:new:|after:next', { posts: [redditPost({ id: 'second', createdUtc: stamp })] }],
    ]));
    const provider = new RedditSourceProvider(client, new StaticTokenProvider());
    const context = scanContext({ maxItems: 4, redditHistoricalBestEffort: true,
      targetPublishedWindow: { startInclusive: '2026-12-19T00:00:00.000Z', endExclusive: '2026-12-20T00:00:00.000Z', observedAt: '2026-12-28T00:00:00.000Z' },
      scanPasses: [{ mode: 'listing', subreddit: 'ClaudeAI', listing: 'top', topTime: 'day', maxItems: 2 }] });
    const result = await provider.scan(provider.planScan({ mode: 'search', query: 'ClaudeAI top' }, context), context);
    expect(client.listingRequests.map(request => [request.listing, request.after])).toEqual([['top', undefined], ['new', undefined], ['new', 'next']]);
    expect(result.items.map(item => item.externalId).sort()).toEqual(['reddit:t3_first', 'reddit:t3_second']);
    expect(result.collection).toEqual({ complete: false, backfillPending: true });
    const telemetry = buildSourceFetchTelemetry({ scanned: { result, targetItemCount: 4, pageCount: 1,
      paginationDuplicateItemCount: 0, paginationStopReason: 'single_page' }, filteredResult: result, context });
    const persisted = successfulScanCollectionExecutionMetadata({ providerKey: 'reddit', sourceQuery: { mode: 'search', query: 'ClaudeAI top' },
      telemetry, insertedItemCount: 2, storageDuplicateItemCount: 0 });
    expect(persisted).toMatchObject({ collectionComplete: false, backfillPending: true });
  });
  it('bounds historical pagination and stops a repeating cursor', async () => {
    const client = new CapturingRedditClient(new Map([
      ['ClaudeAI:top:month|after:', { after: 'a', posts: [] }],
      ['ClaudeAI:top:month|after:a', { after: 'b', posts: [] }],
      ['ClaudeAI:top:month|after:b', { after: 'a', posts: [] }],
      ['ClaudeAI:new:|after:', { after: '1', posts: [] }],
      ['ClaudeAI:new:|after:1', { after: '2', posts: [] }],
      ['ClaudeAI:new:|after:2', { after: '3', posts: [] }],
      ['ClaudeAI:new:|after:3', { after: '4', posts: [] }],
      ['ClaudeAI:new:|after:4', { after: '5', posts: [] }],
      ['ClaudeAI:new:|after:5', { posts: [redditPost({ id: 'must_not_fetch' })] }],
    ]));
    const provider = new RedditSourceProvider(client, new StaticTokenProvider());
    const context = scanContext({ maxItems: 4, redditHistoricalBestEffort: true,
      targetPublishedWindow: { startInclusive: '2026-12-19T00:00:00.000Z', endExclusive: '2026-12-20T00:00:00.000Z', observedAt: '2026-12-28T00:00:00.000Z' },
      scanPasses: [{ mode: 'listing', subreddit: 'ClaudeAI', listing: 'top', topTime: 'day', maxItems: 2 }] });
    const result = await provider.scan(provider.planScan({ mode: 'search', query: 'ClaudeAI top' }, context), context);
    expect(client.listingRequests.filter(request => request.listing === 'top')).toHaveLength(3);
    expect(client.listingRequests.filter(request => request.listing === 'new')).toHaveLength(5);
    expect(result.items).toEqual([]);
    expect(result.collection).toEqual({ complete: false, backfillPending: true });
  });
  it('does not present a rate-limited historical scan as a successful partial', async () => {
    const client = new CapturingRedditClient(new Map());
    jest.spyOn(client, 'listSubredditPosts').mockRejectedValue(new Error('429 rate limited'));
    const provider = new RedditSourceProvider(client, new StaticTokenProvider());
    const context = scanContext({ maxItems: 4, redditHistoricalBestEffort: true,
      targetPublishedWindow: { startInclusive: '2026-12-19T00:00:00.000Z', endExclusive: '2026-12-20T00:00:00.000Z', observedAt: '2026-12-28T00:00:00.000Z' },
      scanPasses: [{ mode: 'listing', subreddit: 'ClaudeAI', listing: 'top', topTime: 'day', maxItems: 2 }] });
    await expect(provider.scan(provider.planScan({ mode: 'search', query: 'ClaudeAI top' }, context), context)).rejects.toThrow('429 rate limited');
  });
  it("keeps top/day for an open target day instead of widening to week", async () => {
    const client = new CapturingRedditClient(
      new Map<string, RedditListingPage>([
        [
          "ClaudeAI:top:day|after:",
          {
            posts: [
              redditPost({
                id: "today",
                createdUtc: Date.parse("2026-07-09T12:00:00Z") / 1000,
              }),
            ],
          },
        ],
      ]),
    );
    const provider = new RedditSourceProvider(
      client,
      new StaticTokenProvider(),
    );
    const context = scanContext({
      maxItems: 2,
      targetPublishedWindow: {
        startInclusive: "2026-07-09T00:00:00.000Z",
        endExclusive: "2026-07-10T00:00:00.000Z",
        observedAt: "2026-07-09T18:00:00.000Z",
      },
      scanPasses: [
        {
          mode: "listing",
          subreddit: "ClaudeAI",
          listing: "top",
          topTime: "day",
          maxItems: 2,
        },
      ],
      adaptivePagination: {
        enabled: true,
        targetItems: 2,
        maxPages: 2,
        minNewItemsPerPage: 1,
        maxDuplicateRate: 0.75,
      },
    });
    const plan = provider.planScan(
      { mode: "search", query: "ClaudeAI top" },
      context,
    );

    const result = await provider.scan(plan, context);

    expect(client.listingRequests.map((request) => request.topTime)).toEqual([
      "day",
    ]);
    expect(result.items.map((item) => item.externalId)).toEqual([
      "reddit:t3_today",
    ]);
  });

  it("continues past newer Reddit pages and counts only target-window posts", async () => {
    const client = new CapturingRedditClient(
      new Map<string, RedditListingPage>([
        [
          "ClaudeAI:top:week|after:",
          {
            after: "page-2",
            posts: [
              redditPost({
                id: "newer",
                createdUtc: Date.parse("2026-07-08T12:00:00Z") / 1000,
              }),
            ],
          },
        ],
        [
          "ClaudeAI:top:week|after:page-2",
          {
            posts: [
              redditPost({
                id: "target",
                createdUtc: Date.parse("2026-07-07T12:00:00Z") / 1000,
              }),
            ],
          },
        ],
      ]),
    );
    const provider = new RedditSourceProvider(
      client,
      new StaticTokenProvider(),
    );
    const context = scanContext({
      maxItems: 2,
      targetPublishedWindow: {
        startInclusive: "2026-07-07T00:00:00.000Z",
        endExclusive: "2026-07-08T00:00:00.000Z",
      },
      scanPasses: [
        {
          mode: "listing",
          subreddit: "ClaudeAI",
          listing: "top",
          topTime: "day",
          maxItems: 2,
        },
      ],
      adaptivePagination: {
        enabled: true,
        targetItems: 2,
        maxPages: 2,
        minNewItemsPerPage: 1,
        maxDuplicateRate: 0.75,
      },
    });
    const plan = provider.planScan(
      { mode: "search", query: "ClaudeAI top" },
      context,
    );

    const result = await provider.scan(plan, context);

    expect(client.listingRequests.map((request) => request.after)).toEqual([
      undefined,
      "page-2",
    ]);
    expect(client.listingRequests.map((request) => request.topTime)).toEqual([
      "week",
      "week",
    ]);
    expect(result.items.map((item) => item.externalId)).toEqual([
      "reddit:t3_target",
    ]);
    expect(result.warnings).toContain(
      "reddit_adaptive_pagination.stats;pass=ClaudeAI:top:day;pages=2;items=1;duplicates=0",
    );
  });
});

class StaticTokenProvider implements RedditTokenProviderPort {
  async getAccessToken(): Promise<string> {
    return "reddit-app-only-token";
  }
}

class CapturingRedditClient implements RedditClientPort {
  readonly listingRequests: RedditListSubredditPostsRequest[] = [];
  readonly searchRequests: RedditSearchPostsRequest[] = [];

  constructor(
    private readonly listingResponses: ReadonlyMap<string, RedditListingPage>,
  ) {}

  async listSubredditPosts(
    request: RedditListSubredditPostsRequest,
  ): Promise<RedditListingPage> {
    this.listingRequests.push(request);

    return this.listingResponses.get(listingPageKey(request)) ?? { posts: [] };
  }

  async searchPosts(request: RedditSearchPostsRequest): Promise<RedditListingPage> {
    this.searchRequests.push(request);
    return { posts: [] };
  }

  async listPostComments(): Promise<RedditCommentPage> {
    return { comments: [] };
  }
}

const listingPageKey = (request: RedditListSubredditPostsRequest): string =>
  `${request.subreddit}:${request.listing}:${request.topTime ?? ""}|after:${request.after ?? ""}`;

function scanContext(config: SourceRuntimeConfig): SourceProviderScanContext {
  return {
    tenantId: tenantId("tenant-reddit-target-window-test"),
    workspaceId: workspaceId("workspace-reddit-target-window-test"),
    sourceBindingId: "source-binding-reddit-target-window-test",
    scanJobId: "scan-job-reddit-target-window-test",
    correlationId: "correlation-reddit-target-window-test",
    config,
  };
}

function redditPost(overrides: Partial<RedditListingPage["posts"][number]>) {
  const id = overrides.id ?? "post-1";

  return {
    id,
    name: `t3_${id}`,
    subreddit: "ClaudeAI",
    title: "Claude Code Reddit signal",
    selftext: "Useful discussion.",
    permalink: `/r/ClaudeAI/comments/${id}/reddit_post/`,
    createdUtc: Date.parse("2026-07-07T12:00:00Z") / 1000,
    score: 42,
    ...overrides,
  };
}
