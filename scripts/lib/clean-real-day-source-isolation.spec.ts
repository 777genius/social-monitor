import { RegistrySourceFetcherAdapter } from "@social-monitor/ingestion/adapters/source/registry-source-fetcher.adapter";
import { status } from "@grpc/grpc-js";
import { GrpcXDailyCollectorClient } from "@social-monitor/ingestion/adapters/source/x-twitter-experimental-daily/grpc-x-daily-collector-client";
import { HackerNewsSourceProvider } from "@social-monitor/ingestion/adapters/source/hacker-news/hacker-news-source.provider";
import { HttpReadabilityArticleContentExtractor } from "@social-monitor/ingestion/adapters/enrichment/http-readability-article-content-extractor";
import { SourceFetchError } from "@social-monitor/ingestion/ports";
import { SystemClock } from "@social-monitor/shared-kernel";
import { AcquisitionDatabaseFixture } from "./clean-real-day-engagement.spec-support";
import { executeCleanRealDayProviderAcquisition, type CleanRealDaySourceBindingTarget } from "./clean-real-day-provider-acquisition";
import type { GitHubTrendingDurableSnapshotReader } from "./github-trending-durable-snapshot-reuse";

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
      providerKey: "hacker-news", cursorPayload: { cursor: "synthetic-hn-next" } })]);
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

it.each(["hacker-news", "reddit"] as const)("records a source failure and persists a later %s source", async (healthyProvider) => {
  const db = new AcquisitionDatabaseFixture();
  const now = new Date("2026-09-04T12:00:00.000Z");
  const scope = { tenantId: "11111111-1111-4111-8111-111111111111",
    workspaceId: "22222222-2222-4222-8222-222222222222",
    interestId: "33333333-3333-4333-8333-333333333333", interestQuery: "synthetic" };
  const failed: CleanRealDaySourceBindingTarget = { ...scope, providerKey: "reddit",
    sourceBindingId: "44444444-4444-4444-8444-444444444444", scanPolicyId: "55555555-5555-4555-8555-555555555555",
    config: { mode: "search", limit: 1 }, sourceQuery: { mode: "search", query: "synthetic" } };
  const healthy: CleanRealDaySourceBindingTarget = { ...failed, providerKey: healthyProvider,
    sourceBindingId: "66666666-6666-4666-8666-666666666666", scanPolicyId: "77777777-7777-4777-8777-777777777777" };
  jest.spyOn(SystemClock.prototype, "now").mockReturnValue(now);
  jest.spyOn(HttpReadabilityArticleContentExtractor.prototype, "extract")
    .mockRejectedValue(new Error("Synthetic test does not make HTTP requests"));
  const fetch = jest.spyOn(RegistrySourceFetcherAdapter.prototype, "fetch").mockImplementation(async (command) => {
    if (command.sourceBindingId === failed.sourceBindingId) {
      throw new SourceFetchError({ providerKey: "reddit", kind: "rate_limited", retryable: true,
        message: "Synthetic provider rate limit" });
    }
    if (command.sourceBindingId !== healthy.sourceBindingId) throw new Error("Unexpected synthetic binding");
    return { items: [{ externalId: "synthetic-hn-post", canonicalUrl: "https://example.test/synthetic-hn-post",
      title: "Synthetic", body: "Synthetic", publishedAt: now }], nextCursor: "synthetic-hn-cursor", warnings: [] };
  });
  try {
    const results = await executeCleanRealDayProviderAcquisition({ targets: [failed, healthy], connection: db.connection,
      durableSnapshotReader: {} as GitHubTrendingDurableSnapshotReader, requestedUtcDay: "2026-09-04",
      targetWindowEndedAt: new Date("2026-09-05T00:00:00Z"), runStartedAt: now, waitForXReadiness: false });
    expect(fetch.mock.calls[0]?.[0].sourceBindingId).toBe(failed.sourceBindingId);
    expect(fetch.mock.calls.map(([command]) => command.sourceBindingId)).toContain(healthy.sourceBindingId);
    expect(results[0]).toMatchObject({ providerKey: "reddit", status: "failed" });
    expect(results[1]).toMatchObject({ providerKey: healthyProvider, status: "succeeded" });
    expect(db.rows("sourceItem")).toEqual([expect.objectContaining({ sourceBindingId: healthy.sourceBindingId })]);
    expect(db.rows("scanAttempt")).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceBindingId: failed.sourceBindingId, status: "FAILED" }),
      expect.objectContaining({ sourceBindingId: healthy.sourceBindingId, status: "SUCCEEDED" }),
    ]));
    expect(db.rows("feedItem")).toHaveLength(1);
    expect(db.rows("cursorCheckpoint")).toEqual([expect.objectContaining({ sourceBindingId: healthy.sourceBindingId,
      providerKey: healthyProvider, cursorPayload: { cursor: "synthetic-hn-cursor" } })]);
    expect(db.rows("sourceScanAdmission")).toEqual([expect.objectContaining({ sourceBindingId: failed.sourceBindingId })]);
  } finally {
    jest.restoreAllMocks();
  }
});

it("continues scheduled acquisition when a provider cannot initialize", async () => {
  const previous = process.env.REDDIT_REFRESH_TOKEN_URL;
  const db = new AcquisitionDatabaseFixture();
  const now = new Date("2026-09-04T12:00:00.000Z");
  const failed: CleanRealDaySourceBindingTarget = {
    tenantId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222",
    interestId: "33333333-3333-4333-8333-333333333333", interestQuery: "synthetic", providerKey: "reddit",
    sourceBindingId: "44444444-4444-4444-8444-444444444444", scanPolicyId: "55555555-5555-4555-8555-555555555555",
    config: { mode: "search", limit: 1 }, sourceQuery: { mode: "search", query: "synthetic" },
  };
  const healthy: CleanRealDaySourceBindingTarget = { ...failed, providerKey: "hacker-news",
    sourceBindingId: "66666666-6666-4666-8666-666666666666", scanPolicyId: "77777777-7777-4777-8777-777777777777" };
  process.env.REDDIT_REFRESH_TOKEN_URL = "http://example.invalid/synthetic";
  jest.spyOn(SystemClock.prototype, "now").mockReturnValue(now);
  jest.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Synthetic test must not use HTTP"));
  jest.spyOn(HttpReadabilityArticleContentExtractor.prototype, "extract").mockRejectedValue(new Error("No HTTP"));
  const scan = jest.spyOn(HackerNewsSourceProvider.prototype, "scan").mockResolvedValue({
    items: [{ externalId: "synthetic-hn-init", canonicalUrl: "https://example.test/synthetic-hn-init",
      title: "Synthetic", body: "Synthetic", publishedAt: now }], nextCursor: "synthetic-next", warnings: [],
  });
  try {
    const results = await executeCleanRealDayProviderAcquisition({ targets: [failed, healthy], connection: db.connection,
      durableSnapshotReader: {} as GitHubTrendingDurableSnapshotReader, requestedUtcDay: "2026-09-04",
      targetWindowEndedAt: new Date("2026-09-05T00:00:00Z"), runStartedAt: now, waitForXReadiness: false });
    expect(results.find((result) => result.providerKey === "reddit")?.status).toBe("failed");
    expect(results.find((result) => result.providerKey === "hacker-news")?.status).toBe("succeeded");
    expect(scan).toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(db.rows("sourceItem")).toEqual([expect.objectContaining({ sourceBindingId: healthy.sourceBindingId })]);
    expect(db.rows("feedItem")).toHaveLength(1);
    expect(db.rows("cursorCheckpoint")).toEqual([expect.objectContaining({ sourceBindingId: healthy.sourceBindingId,
      providerKey: "hacker-news", cursorPayload: { cursor: "synthetic-next" } })]);
    expect(db.rows("scanAttempt")).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceBindingId: failed.sourceBindingId, status: "FAILED" }),
      expect.objectContaining({ sourceBindingId: healthy.sourceBindingId, status: "SUCCEEDED" }),
    ]));
  } finally {
    if (previous === undefined) delete process.env.REDDIT_REFRESH_TOKEN_URL;
    else process.env.REDDIT_REFRESH_TOKEN_URL = previous;
    jest.restoreAllMocks();
  }
});

it.each(["reddit", "x-twitter"] as const)("persists an independent source while %s is held", async (heldProvider) => {
  const savedX = { enabled: process.env.X_COLLECTOR_ENABLED, address: process.env.X_COLLECTOR_GRPC_ADDRESS };
  process.env.X_COLLECTOR_ENABLED = "1";
  process.env.X_COLLECTOR_GRPC_ADDRESS = "127.0.0.1:54321";
  const db = new AcquisitionDatabaseFixture();
  const now = new Date("2026-09-04T12:00:00.000Z");
  const scope = { tenantId: "11111111-1111-4111-8111-111111111111",
    workspaceId: "22222222-2222-4222-8222-222222222222",
    interestId: "33333333-3333-4333-8333-333333333333", interestQuery: "synthetic" };
  const held: CleanRealDaySourceBindingTarget = { ...scope, providerKey: heldProvider,
    sourceBindingId: "44444444-4444-4444-8444-444444444444", scanPolicyId: "55555555-5555-4555-8555-555555555555",
    config: { mode: "search", limit: 1 }, sourceQuery: { mode: "search", query: "synthetic" } };
  const healthy: CleanRealDaySourceBindingTarget = { ...held, providerKey: "hacker-news",
    sourceBindingId: "66666666-6666-4666-8666-666666666666", scanPolicyId: "77777777-7777-4777-8777-777777777777" };
  let releaseHeld!: () => void, markHealthyCursor!: () => void, markHeldStarted!: () => void;
  const hold = new Promise<void>((resolve) => { releaseHeld = resolve; });
  const healthyCursor = new Promise<void>((resolve) => { markHealthyCursor = resolve; });
  const heldStarted = new Promise<void>((resolve) => { markHeldStarted = resolve; });
  let holding = false;
  let timer: NodeJS.Timeout | undefined;
  jest.spyOn(SystemClock.prototype, "now").mockReturnValue(now);
  jest.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Synthetic test must not use HTTP"));
  jest.spyOn(HttpReadabilityArticleContentExtractor.prototype, "extract").mockRejectedValue(new Error("No HTTP"));
  const cursorTable = db.tables.cursorCheckpoint!;
  const createCursor = cursorTable.create.bind(cursorTable);
  jest.spyOn(cursorTable, "create").mockImplementation(async (args) => {
    const row = await createCursor(args);
    if (args.data?.sourceBindingId === healthy.sourceBindingId) markHealthyCursor();
    return row;
  });
  jest.spyOn(RegistrySourceFetcherAdapter.prototype, "fetch").mockImplementation(async (command) => {
    if (command.sourceBindingId === held.sourceBindingId) {
      holding = true;
      markHeldStarted();
      await hold;
      holding = false;
      throw new SourceFetchError({ providerKey: heldProvider, kind: "rate_limited",
        retryable: true, message: "synthetic held source failure" });
    }
    if (command.sourceBindingId !== healthy.sourceBindingId) throw new Error("Unexpected synthetic binding");
    return { items: [{ externalId: "synthetic-parallel-hn", canonicalUrl: "https://example.test/synthetic-parallel-hn",
      title: "Synthetic", body: "Synthetic", publishedAt: now }], nextCursor: "synthetic-parallel-cursor", warnings: [] };
  });
  const pending = executeCleanRealDayProviderAcquisition({ targets: [held, healthy], connection: db.connection,
    durableSnapshotReader: {} as GitHubTrendingDurableSnapshotReader, requestedUtcDay: "2026-09-04",
    targetWindowEndedAt: new Date("2026-09-05T00:00:00Z"), runStartedAt: now, waitForXReadiness: false,
    parallelInitialSources: true });
  // Attach a rejection handler immediately, and always drain the real operation.
  const settled = pending.then((value) => ({ value }), (error: unknown) => ({ error }));
  try {
    const observed = await Promise.race([
      Promise.all([healthyCursor, heldStarted]).then(() => "cursor" as const),
      settled.then(() => "settled" as const),
      new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), 5_000); }),
    ]);
    expect(observed).toBe("cursor");
    expect(holding).toBe(true);
    expect(db.rows("sourceItem")).toEqual([expect.objectContaining({ sourceBindingId: healthy.sourceBindingId })]);
    expect(db.rows("feedItem")).toEqual([expect.objectContaining({ sourceBindingId: healthy.sourceBindingId })]);
    expect(db.rows("cursorCheckpoint")).toEqual([expect.objectContaining({ sourceBindingId: healthy.sourceBindingId,
      providerKey: "hacker-news", cursorPayload: { cursor: "synthetic-parallel-cursor" } })]);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    releaseHeld();
    await settled;
    if (savedX.enabled === undefined) delete process.env.X_COLLECTOR_ENABLED; else process.env.X_COLLECTOR_ENABLED = savedX.enabled;
    if (savedX.address === undefined) delete process.env.X_COLLECTOR_GRPC_ADDRESS; else process.env.X_COLLECTOR_GRPC_ADDRESS = savedX.address;
    jest.restoreAllMocks();
  }
  const completed = await settled;
  if ("error" in completed) throw completed.error;
  expect(completed.value).toEqual(expect.arrayContaining([
    expect.objectContaining({ providerKey: heldProvider, status: "failed" }),
    expect.objectContaining({ providerKey: "hacker-news", status: "succeeded" }),
  ]));
}, 15_000);

it("reports a feed lock conflict without advancing its cursor while another source succeeds", async () => {
  const db = new AcquisitionDatabaseFixture();
  const now = new Date("2026-09-04T12:00:00.000Z");
  const scope = { tenantId: "11111111-1111-4111-8111-111111111111",
    workspaceId: "22222222-2222-4222-8222-222222222222",
    interestId: "33333333-3333-4333-8333-333333333333", interestQuery: "synthetic" };
  const blocked: CleanRealDaySourceBindingTarget = { ...scope, providerKey: "reddit",
    sourceBindingId: "44444444-4444-4444-8444-444444444444", scanPolicyId: "55555555-5555-4555-8555-555555555555",
    config: { mode: "search", limit: 1 }, sourceQuery: { mode: "search", query: "synthetic" } };
  const independent: CleanRealDaySourceBindingTarget = { ...blocked, providerKey: "hacker-news",
    sourceBindingId: "66666666-6666-4666-8666-666666666666", scanPolicyId: "77777777-7777-4777-8777-777777777777" };
  let releaseIndependent!: () => void, markIndependentStarted!: () => void;
  const conflictObserved = new Promise<void>((resolve) => { releaseIndependent = resolve; });
  const independentStarted = new Promise<void>((resolve) => { markIndependentStarted = resolve; });
  let conflicts = 0, timer: NodeJS.Timeout | undefined;
  jest.spyOn(SystemClock.prototype, "now").mockReturnValue(now);
  jest.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Synthetic test must not use HTTP"));
  jest.spyOn(HttpReadabilityArticleContentExtractor.prototype, "extract").mockRejectedValue(new Error("No HTTP"));
  const feedTable = db.tables.feedItem!;
  const upsert = feedTable.upsert.bind(feedTable);
  jest.spyOn(feedTable, "upsert").mockImplementation(async (args) => {
    if (args.create?.sourceBindingId === blocked.sourceBindingId) {
      conflicts += 1;
      releaseIndependent();
      throw Object.assign(new Error("synthetic feed lock timeout"), { code: "55P03" });
    }
    return upsert(args);
  });
  jest.spyOn(RegistrySourceFetcherAdapter.prototype, "fetch").mockImplementation(async (command) => {
    if (command.sourceBindingId === independent.sourceBindingId) {
      markIndependentStarted();
      await conflictObserved;
      // The fixture models rollback by restoring snapshots; wait until the
      // failing transaction has unwound before the other source writes.
      await new Promise<void>((resolve) => setImmediate(resolve));
    } else if (command.sourceBindingId === blocked.sourceBindingId) {
      await independentStarted;
    } else throw new Error("Unexpected synthetic binding");
    const isIndependent = command.sourceBindingId === independent.sourceBindingId;
    return { items: [{ externalId: isIndependent ? "synthetic-feed-c" : "synthetic-feed-b",
      canonicalUrl: isIndependent ? "https://example.test/feed-c" : "https://example.test/feed-b",
      title: "Synthetic", body: "Synthetic", publishedAt: now }],
    nextCursor: isIndependent ? "synthetic-cursor-c" : "synthetic-cursor-b", warnings: [] };
  });
  const pending = executeCleanRealDayProviderAcquisition({ targets: [blocked, independent], connection: db.connection,
    durableSnapshotReader: {} as GitHubTrendingDurableSnapshotReader, requestedUtcDay: "2026-09-04",
    targetWindowEndedAt: new Date("2026-09-05T00:00:00Z"), runStartedAt: now, waitForXReadiness: false,
    parallelInitialSources: true });
  const settled = pending.then((value) => ({ value }), (error: unknown) => ({ error }));
  try {
    const observed = await Promise.race([
      settled,
      new Promise<{ timeout: true }>((resolve) => { timer = setTimeout(() => resolve({ timeout: true }), 5_000); }),
    ]);
    if ("timeout" in observed) throw new Error("Synthetic feed conflict test timed out");
    if ("error" in observed) throw observed.error;
    expect(conflicts).toBe(1);
    expect(observed.value).toEqual(expect.arrayContaining([
      expect.objectContaining({ providerKey: "reddit", status: "failed" }),
      expect.objectContaining({ providerKey: "hacker-news", status: "succeeded" }),
    ]));
    expect(db.rows("sourceItem")).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceBindingId: blocked.sourceBindingId }),
      expect.objectContaining({ sourceBindingId: independent.sourceBindingId }),
    ]));
    expect(db.rows("feedItem")).toEqual([expect.objectContaining({ sourceBindingId: independent.sourceBindingId })]);
    expect(db.rows("cursorCheckpoint")).toEqual([expect.objectContaining({ sourceBindingId: independent.sourceBindingId,
      providerKey: "hacker-news", cursorPayload: { cursor: "synthetic-cursor-c" } })]);
    expect(db.rows("scanAttempt")).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceBindingId: blocked.sourceBindingId, status: "FAILED" }),
      expect.objectContaining({ sourceBindingId: independent.sourceBindingId, status: "SUCCEEDED" }),
    ]));
    expect(db.rows("sourceScanAdmission")).toEqual([
      expect.objectContaining({ sourceBindingId: blocked.sourceBindingId }),
    ]);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    markIndependentStarted();
    releaseIndependent();
    await settled;
    jest.restoreAllMocks();
  }
}, 15_000);
