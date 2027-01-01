import { SystemClock } from '@social-monitor/shared-kernel';
import { credentials, Server, ServerCredentials, status, type ServerUnaryCall } from '@grpc/grpc-js';
import { XCollectorServiceClient, XCollectorServiceService, type CollectDailySearchRequest,
  type CollectDailySearchResponse } from '@social-monitor/contracts/generated/grpc/x_collector/v1/x_collector';
import { GrpcXDailyCollectorClient } from '@social-monitor/ingestion/adapters/source/x-twitter-experimental-daily/grpc-x-daily-collector-client';
import { HackerNewsSourceProvider } from '@social-monitor/ingestion/adapters/source/hacker-news/hacker-news-source.provider';
import { HttpReadabilityArticleContentExtractor } from '@social-monitor/ingestion/adapters/enrichment/http-readability-article-content-extractor';
import { RedditRefreshTokenProvider } from '@social-monitor/ingestion/adapters/source/reddit/refresh-token-reddit-token-provider';
import { SourceFetchError } from '@social-monitor/ingestion/ports';
import { buildProviderRegistry } from './clean-real-day-source-providers';
import { AcquisitionDatabaseFixture } from './clean-real-day-engagement.spec-support';
import { executeCleanRealDayProviderAcquisition, type CleanRealDaySourceBindingTarget } from './clean-real-day-provider-acquisition';
import type { GitHubTrendingDurableSnapshotReader } from './github-trending-durable-snapshot-reuse';

it('isolates malformed Reddit initialization from other collection providers', async () => {
  const previous = process.env.REDDIT_REFRESH_TOKEN_URL;
  process.env.REDDIT_REFRESH_TOKEN_URL = 'http://example.invalid/synthetic-private-path';
  try {
    const registry = buildProviderRegistry(new SystemClock(), true);
    const failure = await registry.getProvider('reddit').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SourceFetchError);
    expect(failure).toMatchObject({ providerKey: 'reddit', kind: 'unknown', retryable: false,
      message: 'Provider initialization failed' });
    const healthy = await registry.getProvider('hacker-news');
    expect(healthy?.key()).toBe('hacker-news');
    expect(await registry.getProvider('hacker-news')).toBe(healthy);
    expect((await registry.getProvider('rss'))?.key()).toBe('rss');
    const profiles = await registry.listCapabilityProfiles();
    expect(profiles.map((profile) => profile.providerKey)).toEqual(expect.arrayContaining(['hacker-news', 'rss']));
    expect(profiles.map((profile) => profile.providerKey)).not.toContain('reddit');
    expect((await registry.listReadinessProfiles()).map((profile) => profile.providerKey)).toContain('reddit');
  } finally {
    if (previous === undefined) delete process.env.REDDIT_REFRESH_TOKEN_URL;
    else process.env.REDDIT_REFRESH_TOKEN_URL = previous;
  }
});

it('times out an unresponsive local X collector and persists a later source', async () => {
  const server = new Server();
  let requests = 0, cancellations = 0;
  let sawCancellation!: () => void;
  const cancelled = new Promise<void>((resolve) => { sawCancellation = resolve; });
  server.addService(XCollectorServiceService, { collectDailySearch(call: ServerUnaryCall<CollectDailySearchRequest, CollectDailySearchResponse>) {
    requests += 1;
    call.on('cancelled', () => { cancellations += 1; sawCancellation(); });
  } });
  const port = await new Promise<number>((resolve, reject) => {
    server.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(), (error, value) =>
      error ? reject(error) : resolve(value));
  });
  const saved = { enabled: process.env.X_COLLECTOR_ENABLED, address: process.env.X_COLLECTOR_GRPC_ADDRESS,
    timeout: process.env.X_COLLECTOR_GRPC_TIMEOUT_MS };
  process.env.X_COLLECTOR_ENABLED = '1';
  process.env.X_COLLECTOR_GRPC_ADDRESS = `127.0.0.1:${port}`;
  process.env.X_COLLECTOR_GRPC_TIMEOUT_MS = '1000';
  const clients: XCollectorServiceClient[] = [];
  jest.spyOn(GrpcXDailyCollectorClient, 'connect').mockImplementation(({ address, clock, options }) => {
    const raw = new XCollectorServiceClient(address, credentials.createInsecure());
    clients.push(raw);
    return new GrpcXDailyCollectorClient(raw, clock, options);
  });
  const network = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected external network'));
  jest.spyOn(HttpReadabilityArticleContentExtractor.prototype, 'extract').mockRejectedValue(new Error('No external HTTP'));
  const now = new Date();
  jest.spyOn(HackerNewsSourceProvider.prototype, 'scan').mockResolvedValue({ items: [{
    externalId: 'synthetic-hn-after-timeout', canonicalUrl: 'https://example.test/synthetic-hn-after-timeout',
    title: 'Synthetic', body: 'Synthetic', publishedAt: now,
  }], nextCursor: 'synthetic-timeout-next', warnings: [] });
  const db = new AcquisitionDatabaseFixture();
  const x: CleanRealDaySourceBindingTarget = {
    tenantId: '11111111-1111-4111-8111-111111111111', workspaceId: '22222222-2222-4222-8222-222222222222',
    interestId: '33333333-3333-4333-8333-333333333333', interestQuery: 'synthetic', providerKey: 'x-twitter',
    sourceBindingId: '44444444-4444-4444-8444-444444444444', scanPolicyId: '55555555-5555-4555-8555-555555555555',
    config: { mode: 'search', limit: 1 }, sourceQuery: { mode: 'search', query: 'synthetic' },
  };
  const hn: CleanRealDaySourceBindingTarget = { ...x, providerKey: 'hacker-news',
    sourceBindingId: '66666666-6666-4666-8666-666666666666', scanPolicyId: '77777777-7777-4777-8777-777777777777' };
  let timer: NodeJS.Timeout | undefined;
  try {
    const end = new Date(`${now.toISOString().slice(0, 10)}T00:00:00.000Z`);
    end.setUTCDate(end.getUTCDate() + 1);
    const results = await executeCleanRealDayProviderAcquisition({ targets: [x, hn], connection: db.connection,
      durableSnapshotReader: {} as GitHubTrendingDurableSnapshotReader, requestedUtcDay: now.toISOString().slice(0, 10),
      targetWindowEndedAt: end, runStartedAt: now, waitForXReadiness: false });
    const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('No gRPC cancellation')), 2_000); });
    await Promise.race([cancelled, deadline]);
    expect(results[0]).toMatchObject({ providerKey: 'x-twitter', status: 'failed', attemptCount: 1,
      observability: { failureKind: 'unavailable' } });
    expect(results[0]).not.toHaveProperty('nonRetryable');
    expect(results[1]).toMatchObject({ providerKey: 'hacker-news', status: 'succeeded' });
    expect(requests).toBeGreaterThan(0);
    expect(cancellations).toBeGreaterThan(0);
    expect(db.rows('sourceItem')).toEqual([expect.objectContaining({ sourceBindingId: hn.sourceBindingId })]);
    expect(db.rows('feedItem')).toHaveLength(1);
    expect(db.rows('cursorCheckpoint')).toEqual([expect.objectContaining({ sourceBindingId: hn.sourceBindingId,
      cursorPayload: { cursor: 'synthetic-timeout-next' } })]);
    expect(network).not.toHaveBeenCalled();
  } finally {
    if (timer) clearTimeout(timer);
    for (const client of clients) client.close();
    server.forceShutdown();
    if (saved.enabled === undefined) delete process.env.X_COLLECTOR_ENABLED; else process.env.X_COLLECTOR_ENABLED = saved.enabled;
    if (saved.address === undefined) delete process.env.X_COLLECTOR_GRPC_ADDRESS; else process.env.X_COLLECTOR_GRPC_ADDRESS = saved.address;
    if (saved.timeout === undefined) delete process.env.X_COLLECTOR_GRPC_TIMEOUT_MS; else process.env.X_COLLECTOR_GRPC_TIMEOUT_MS = saved.timeout;
    jest.restoreAllMocks();
  }
}, 20_000);

it('persists a healthy source while the X collector is still unresponsive', async () => {
  const server = new Server();
  let requests = 0, cancellations = 0;
  server.addService(XCollectorServiceService, { collectDailySearch(call: ServerUnaryCall<CollectDailySearchRequest, CollectDailySearchResponse>) {
    requests += 1;
    call.on('cancelled', () => { cancellations += 1; });
  } });
  const port = await new Promise<number>((resolve, reject) => {
    server.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(), (error, value) =>
      error ? reject(error) : resolve(value));
  });
  const saved = { enabled: process.env.X_COLLECTOR_ENABLED, address: process.env.X_COLLECTOR_GRPC_ADDRESS,
    timeout: process.env.X_COLLECTOR_GRPC_TIMEOUT_MS };
  process.env.X_COLLECTOR_ENABLED = '1';
  process.env.X_COLLECTOR_GRPC_ADDRESS = `127.0.0.1:${port}`;
  process.env.X_COLLECTOR_GRPC_TIMEOUT_MS = '5000';
  const clients: XCollectorServiceClient[] = [];
  jest.spyOn(GrpcXDailyCollectorClient, 'connect').mockImplementation(({ address, clock, options }) => {
    const raw = new XCollectorServiceClient(address, credentials.createInsecure());
    clients.push(raw);
    return new GrpcXDailyCollectorClient(raw, clock, options);
  });
  const network = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected external network'));
  jest.spyOn(HttpReadabilityArticleContentExtractor.prototype, 'extract').mockRejectedValue(new Error('No external HTTP'));
  const now = new Date();
  jest.spyOn(HackerNewsSourceProvider.prototype, 'scan').mockResolvedValue({ items: [{
    externalId: 'synthetic-hn-after-timeout', canonicalUrl: 'https://example.test/synthetic-hn-after-timeout',
    title: 'Synthetic', body: 'Synthetic', publishedAt: now,
  }], nextCursor: 'synthetic-timeout-next', warnings: [] });
  const db = new AcquisitionDatabaseFixture();
  const x: CleanRealDaySourceBindingTarget = {
    tenantId: '11111111-1111-4111-8111-111111111111', workspaceId: '22222222-2222-4222-8222-222222222222',
    interestId: '33333333-3333-4333-8333-333333333333', interestQuery: 'synthetic', providerKey: 'x-twitter',
    sourceBindingId: '44444444-4444-4444-8444-444444444444', scanPolicyId: '55555555-5555-4555-8555-555555555555',
    config: { mode: 'search', limit: 1 }, sourceQuery: { mode: 'search', query: 'synthetic' },
  };
  const hn: CleanRealDaySourceBindingTarget = { ...x, providerKey: 'hacker-news',
    sourceBindingId: '66666666-6666-4666-8666-666666666666', scanPolicyId: '77777777-7777-4777-8777-777777777777' };
  let pending: ReturnType<typeof executeCleanRealDayProviderAcquisition> | undefined;
  try {
    const end = new Date(`${now.toISOString().slice(0, 10)}T00:00:00.000Z`);
    end.setUTCDate(end.getUTCDate() + 1);
    pending = executeCleanRealDayProviderAcquisition({ targets: [x, hn], connection: db.connection,
      durableSnapshotReader: {} as GitHubTrendingDurableSnapshotReader, requestedUtcDay: now.toISOString().slice(0, 10),
      targetWindowEndedAt: end, runStartedAt: now, waitForXReadiness: false });
    const until = Date.now() + 1500;
    while (Date.now() < until && (requests === 0 || db.rows('feedItem').length === 0)) {
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
    expect(requests).toBeGreaterThan(0);
    expect(cancellations).toBe(0);
    expect(db.rows('sourceItem')).toEqual([expect.objectContaining({ sourceBindingId: hn.sourceBindingId })]);
    expect(db.rows('feedItem')).toHaveLength(1);
    expect(db.rows('cursorCheckpoint')).toEqual([expect.objectContaining({ sourceBindingId: hn.sourceBindingId,
      cursorPayload: { cursor: 'synthetic-timeout-next' } })]);
    expect(network).not.toHaveBeenCalled();
  } finally {
    for (const client of clients) client.close();
    server.forceShutdown();
    if (pending) await pending.catch(() => undefined);
    if (saved.enabled === undefined) delete process.env.X_COLLECTOR_ENABLED; else process.env.X_COLLECTOR_ENABLED = saved.enabled;
    if (saved.address === undefined) delete process.env.X_COLLECTOR_GRPC_ADDRESS; else process.env.X_COLLECTOR_GRPC_ADDRESS = saved.address;
    if (saved.timeout === undefined) delete process.env.X_COLLECTOR_GRPC_TIMEOUT_MS; else process.env.X_COLLECTOR_GRPC_TIMEOUT_MS = saved.timeout;
    jest.restoreAllMocks();
  }
}, 20_000);

it('does not retry a non-retryable Reddit constructor failure during scheduled collection', async () => {
  const saved = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('REDDIT_')));
  for (const key of Object.keys(process.env)) if (key.startsWith('REDDIT_')) delete process.env[key];
  process.env.REDDIT_REFRESH_TOKEN_URL = 'http://example.invalid/synthetic';
  const now = new Date('2026-09-04T12:00:00.000Z');
  const db = new AcquisitionDatabaseFixture();
  const reddit: CleanRealDaySourceBindingTarget = {
    tenantId: '11111111-1111-4111-8111-111111111111', workspaceId: '22222222-2222-4222-8222-222222222222',
    interestId: '33333333-3333-4333-8333-333333333333', interestQuery: 'synthetic', providerKey: 'reddit',
    sourceBindingId: '44444444-4444-4444-8444-444444444444', scanPolicyId: '55555555-5555-4555-8555-555555555555',
    config: { mode: 'search', limit: 1 }, sourceQuery: { mode: 'search', query: 'synthetic' },
  };
  const hn: CleanRealDaySourceBindingTarget = { ...reddit, providerKey: 'hacker-news',
    sourceBindingId: '66666666-6666-4666-8666-666666666666', scanPolicyId: '77777777-7777-4777-8777-777777777777' };
  const constructor = jest.spyOn(RedditRefreshTokenProvider, 'fromEnvironment');
  jest.spyOn(SystemClock.prototype, 'now').mockReturnValue(now);
  const network = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected synthetic network'));
  jest.spyOn(HttpReadabilityArticleContentExtractor.prototype, 'extract').mockRejectedValue(new Error('No HTTP'));
  jest.spyOn(HackerNewsSourceProvider.prototype, 'scan').mockResolvedValue({ items: [{
    externalId: 'synthetic-hn-after-reddit', canonicalUrl: 'https://example.test/synthetic-hn-after-reddit',
    title: 'Synthetic', body: 'Synthetic', publishedAt: now,
  }], nextCursor: 'synthetic-hn-next', warnings: [] });
  try {
    const scans = await executeCleanRealDayProviderAcquisition({ targets: [reddit, hn], connection: db.connection,
      durableSnapshotReader: {} as GitHubTrendingDurableSnapshotReader, requestedUtcDay: '2026-09-04',
      targetWindowEndedAt: new Date('2026-09-05T00:00:00Z'), runStartedAt: now, waitForXReadiness: false });
    expect(scans[0]).toMatchObject({ providerKey: 'reddit', status: 'failed', attemptCount: 1,
      observability: { failureKind: 'unknown' } });
    expect(scans[1]).toMatchObject({ providerKey: 'hacker-news', status: 'succeeded' });
    expect(scans[0]).not.toHaveProperty('nonRetryable');
    expect(constructor).toHaveBeenCalledTimes(1);
    expect(db.rows('sourceItem')).toEqual([expect.objectContaining({ sourceBindingId: hn.sourceBindingId })]);
    expect(db.rows('feedItem')).toHaveLength(1);
    expect(db.rows('cursorCheckpoint')).toEqual([expect.objectContaining({ sourceBindingId: hn.sourceBindingId,
      cursorPayload: { cursor: 'synthetic-hn-next' } })]);
    expect(network).not.toHaveBeenCalled();
  } finally {
    for (const key of Object.keys(process.env)) if (key.startsWith('REDDIT_')) delete process.env[key];
    Object.assign(process.env, saved);
    jest.restoreAllMocks();
  }
});

it.each([
  [status.PERMISSION_DENIED, "auth_failed"],
  [status.RESOURCE_EXHAUSTED, "rate_limited"],
] as const)("continues scheduled acquisition after X collector failure %s", async (code, failureKind) => {
  const saved = { enabled: process.env.X_COLLECTOR_ENABLED, address: process.env.X_COLLECTOR_GRPC_ADDRESS };
  process.env.X_COLLECTOR_ENABLED = "1";
  process.env.X_COLLECTOR_GRPC_ADDRESS = "127.0.0.1:54321";
  const now = new Date("2026-09-04T12:00:00.000Z");
  const db = new AcquisitionDatabaseFixture();
  const failed: CleanRealDaySourceBindingTarget = {
    tenantId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222",
    interestId: "33333333-3333-4333-8333-333333333333", interestQuery: "synthetic", providerKey: "x-twitter",
    sourceBindingId: "44444444-4444-4444-8444-444444444444", scanPolicyId: "55555555-5555-4555-8555-555555555555",
    config: { mode: "search", limit: 1 }, sourceQuery: { mode: "search", query: "synthetic" },
  };
  const healthy: CleanRealDaySourceBindingTarget = { ...failed, providerKey: "hacker-news",
    sourceBindingId: "66666666-6666-4666-8666-666666666666", scanPolicyId: "77777777-7777-4777-8777-777777777777" };
  const collect = jest.fn().mockRejectedValue(Object.assign(new Error("Synthetic X failure"), { code }));
  jest.spyOn(GrpcXDailyCollectorClient, "connect").mockReturnValue({ collectDailySearch: collect } as unknown as GrpcXDailyCollectorClient);
  jest.spyOn(SystemClock.prototype, "now").mockReturnValue(now);
  const network = jest.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected synthetic network"));
  jest.spyOn(HttpReadabilityArticleContentExtractor.prototype, "extract").mockRejectedValue(new Error("No HTTP"));
  jest.spyOn(HackerNewsSourceProvider.prototype, "scan").mockResolvedValue({ items: [{
    externalId: "synthetic-hn-after-x", canonicalUrl: "https://example.test/synthetic-hn-after-x",
    title: "Synthetic", body: "Synthetic", publishedAt: now,
  }], nextCursor: "synthetic-hn-next", warnings: [] });
  try {
    const results = await executeCleanRealDayProviderAcquisition({ targets: [failed, healthy], connection: db.connection,
      durableSnapshotReader: {} as GitHubTrendingDurableSnapshotReader, requestedUtcDay: "2026-09-04",
      targetWindowEndedAt: new Date("2026-09-05T00:00:00Z"), runStartedAt: now, waitForXReadiness: false });
    expect(results[0]).toMatchObject({ providerKey: "x-twitter", status: "failed", observability: { failureKind } });
    expect(results[1]).toMatchObject({ providerKey: "hacker-news", status: "succeeded" });
    expect(db.rows("sourceItem")).toEqual([expect.objectContaining({ sourceBindingId: healthy.sourceBindingId })]);
    expect(db.rows("feedItem")).toHaveLength(1);
    expect(db.rows("cursorCheckpoint")).toEqual([expect.objectContaining({ sourceBindingId: healthy.sourceBindingId,
      cursorPayload: { cursor: "synthetic-hn-next" } })]);
    expect(db.rows("scanAttempt")).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceBindingId: failed.sourceBindingId, status: "FAILED" }),
      expect.objectContaining({ sourceBindingId: healthy.sourceBindingId, status: "SUCCEEDED" }),
    ]));
    expect(collect).toHaveBeenCalledTimes(1);
    expect(network).not.toHaveBeenCalled();
  } finally {
    if (saved.enabled === undefined) delete process.env.X_COLLECTOR_ENABLED; else process.env.X_COLLECTOR_ENABLED = saved.enabled;
    if (saved.address === undefined) delete process.env.X_COLLECTOR_GRPC_ADDRESS; else process.env.X_COLLECTOR_GRPC_ADDRESS = saved.address;
    jest.restoreAllMocks();
  }
});
