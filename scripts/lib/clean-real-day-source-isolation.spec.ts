import { RegistrySourceFetcherAdapter } from "@social-monitor/ingestion/adapters/source/registry-source-fetcher.adapter";
import { HackerNewsSourceProvider } from "@social-monitor/ingestion/adapters/source/hacker-news/hacker-news-source.provider";
import { HttpReadabilityArticleContentExtractor } from "@social-monitor/ingestion/adapters/enrichment/http-readability-article-content-extractor";
import { SourceFetchError } from "@social-monitor/ingestion/ports";
import { SystemClock } from "@social-monitor/shared-kernel";
import { AcquisitionDatabaseFixture } from "./clean-real-day-engagement.spec-support";
import { executeCleanRealDayProviderAcquisition, type CleanRealDaySourceBindingTarget } from "./clean-real-day-provider-acquisition";
import type { GitHubTrendingDurableSnapshotReader } from "./github-trending-durable-snapshot-reuse";

it("records one provider failure and persists a later source through the scheduled collection composition", async () => {
  const db = new AcquisitionDatabaseFixture();
  const now = new Date("2026-09-04T12:00:00.000Z");
  const scope = { tenantId: "11111111-1111-4111-8111-111111111111",
    workspaceId: "22222222-2222-4222-8222-222222222222",
    interestId: "33333333-3333-4333-8333-333333333333", interestQuery: "synthetic" };
  const failed: CleanRealDaySourceBindingTarget = { ...scope, providerKey: "reddit",
    sourceBindingId: "44444444-4444-4444-8444-444444444444", scanPolicyId: "55555555-5555-4555-8555-555555555555",
    config: { mode: "search", limit: 1 }, sourceQuery: { mode: "search", query: "synthetic" } };
  const healthy: CleanRealDaySourceBindingTarget = { ...failed, providerKey: "hacker-news",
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
    expect(results.find((result) => result.providerKey === "reddit")?.status).toBe("failed");
    expect(results.find((result) => result.providerKey === "hacker-news")?.status).toBe("succeeded");
    expect(db.rows("sourceItem")).toEqual([expect.objectContaining({ sourceBindingId: healthy.sourceBindingId })]);
    expect(db.rows("scanAttempt")).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceBindingId: failed.sourceBindingId, status: "FAILED" }),
      expect.objectContaining({ sourceBindingId: healthy.sourceBindingId, status: "SUCCEEDED" }),
    ]));
    expect(db.rows("feedItem")).toHaveLength(1);
    expect(db.rows("cursorCheckpoint")).toEqual([expect.objectContaining({ sourceBindingId: healthy.sourceBindingId,
      providerKey: "hacker-news", cursorPayload: { cursor: "synthetic-hn-cursor" } })]);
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
