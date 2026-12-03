import { safeRssFeedDiagnostics } from "../../domain";
import { successfulScanCollectionExecutionMetadata } from "./scan-collection-execution-metadata";

const diagnostic = { requestedFeeds: 4, failedFeeds: 1, notModifiedFeeds: 1, emptyFeeds: 1,
  feedsWithItems: 1, truncatedFeeds: 1, rejectedEntries: 2, limitWarnings: 1, normalizationWarnings: 0,
  historicalWarnings: 0, recencyWarnings: 0, entityWarnings: 0 };

describe("safe RSS diagnostic metadata", () => {
  it("retains only bounded counts and discards extra provider-controlled fields", () => {
    const value = safeRssFeedDiagnostics({ ...diagnostic, url: "https://example.test/?token=FAKE_SECRET", error: "FAKE_SECRET" });
    expect(value).toEqual(diagnostic);
    expect(JSON.stringify(value)).not.toContain("FAKE_SECRET");
  });
  it("rejects invalid, inconsistent or oversized counters", () => {
    for (const value of [{ ...diagnostic, failedFeeds: -1 }, { ...diagnostic, failedFeeds: NaN },
      { ...diagnostic, rejectedEntries: Number.MAX_SAFE_INTEGER + 1 }, { ...diagnostic, requestedFeeds: 3 },
      { ...diagnostic, truncatedFeeds: 4 }]) expect(safeRssFeedDiagnostics(value)).toBeUndefined();
  });
  it("keeps large feed counts exact and marks saturated counters across repeated sanitization", () => {
    const large = { ...diagnostic, requestedFeeds: 1001, failedFeeds: 998, rejectedEntries: 1_000_001 };
    const first = safeRssFeedDiagnostics(large);
    expect(first).toEqual({ ...large, rejectedEntries: 1_000_000, overflowedCounters: ["rejectedEntries"] });
    expect(safeRssFeedDiagnostics(first)).toEqual(first);
    const huge = { ...diagnostic, requestedFeeds: 1_000_003, failedFeeds: 1_000_000 };
    const saturated = safeRssFeedDiagnostics(huge);
    expect(saturated).toEqual({ ...huge, requestedFeeds: 1_000_000, overflowedCounters: ["requestedFeeds"] });
    expect(safeRssFeedDiagnostics(saturated)).toEqual(saturated);
    expect(safeRssFeedDiagnostics({ ...diagnostic, overflowedCounters: ["failedFeeds"] })).toBeUndefined();
  });
  it("keeps zero-feed observations distinct from missing or inconsistent diagnostics", () => {
    const zero = { requestedFeeds: 0, failedFeeds: 0, notModifiedFeeds: 0, emptyFeeds: 0,
      feedsWithItems: 0, truncatedFeeds: 0, rejectedEntries: 0, limitWarnings: 0, normalizationWarnings: 0,
      historicalWarnings: 0, recencyWarnings: 0, entityWarnings: 0 };
    expect(safeRssFeedDiagnostics(zero)).toEqual(zero);
    expect(safeRssFeedDiagnostics(safeRssFeedDiagnostics(zero))).toEqual(zero);
    const telemetry = { rssFeedDiagnostics: zero, targetItemCount: 0, collectedItemCount: 0,
      acceptedItemCount: 0, outsideWindowItemCount: 0, pageCount: 1,
      paginationDuplicateItemCount: 0, paginationStopReason: "single_page" as const, rateLimitEventCount: 0 };
    const persisted = successfulScanCollectionExecutionMetadata({ providerKey: "rss", telemetry,
      sourceQuery: { mode: "url", query: "https://example.test/" }, insertedItemCount: 0, storageDuplicateItemCount: 0 });
    expect(persisted?.rssFeedDiagnostics).toEqual(zero);
    expect(safeRssFeedDiagnostics({ ...zero, failedFeeds: 1 })).toBeUndefined();
    expect(safeRssFeedDiagnostics({ ...zero, rejectedEntries: 1 })).toBeUndefined();
    expect(safeRssFeedDiagnostics({ ...zero, entityWarnings: 1 })).toBeUndefined();
    expect(safeRssFeedDiagnostics(undefined)).toBeUndefined();
  });
  it("allowlists and preserves only the fixed numeric observation failure sentinel", () => {
    const value = safeRssFeedDiagnostics({ observationFailed: 1, error: "FAKE_SECRET", url: "FAKE_SECRET" });
    expect(value).toEqual({ observationFailed: 1 });
    expect(safeRssFeedDiagnostics(value)).toEqual(value);
    for (const invalid of [0, 2, "1", true, null]) expect(safeRssFeedDiagnostics({ observationFailed: invalid })).toBeUndefined();
    expect(JSON.stringify(value)).not.toContain("FAKE_SECRET");
  });
  it("handles boundaries and rejects malformed overflow markers", () => {
    for (const n of [1000, 1001, 1_000_000]) {
      const value = { ...diagnostic, requestedFeeds: n, failedFeeds: n - 3 };
      expect(safeRssFeedDiagnostics(value)).toEqual(value);
    }
    const many = { ...diagnostic, requestedFeeds: 2_000_003, failedFeeds: 1_000_001,
      feedsWithItems: 1_000_000, truncatedFeeds: 1_000_000 };
    const result = safeRssFeedDiagnostics(many);
    expect(result).toMatchObject({ overflowedCounters: ["requestedFeeds", "failedFeeds"] });
    expect(safeRssFeedDiagnostics(result)).toEqual(result);
    expect(safeRssFeedDiagnostics({ ...diagnostic, overflowedCounters: ["bogus"] })).toBeUndefined();
    expect(safeRssFeedDiagnostics({ ...diagnostic, overflowedCounters: ["failedFeeds", "failedFeeds"] })).toBeUndefined();
  });
  it("persists an overflowed aggregate after both telemetry sanitization passes", () => {
    const input = { ...diagnostic, requestedFeeds: 1_000_003, failedFeeds: 1_000_000 };
    const sanitized = safeRssFeedDiagnostics(input);
    const telemetry = { rssFeedDiagnostics: sanitized, targetItemCount: 4, collectedItemCount: 1,
      acceptedItemCount: 1, outsideWindowItemCount: 0, pageCount: 1,
      paginationDuplicateItemCount: 0, paginationStopReason: "single_page" as const, rateLimitEventCount: 0 };
    const result = successfulScanCollectionExecutionMetadata({ providerKey: "rss", telemetry,
      sourceQuery: { mode: "url", query: "https://example.test/" }, insertedItemCount: 0, storageDuplicateItemCount: 0 });
    expect(result?.rssFeedDiagnostics).toEqual(sanitized);
    expect(result?.rssFeedDiagnostics).toMatchObject({ requestedFeeds: 1_000_000, overflowedCounters: ["requestedFeeds"] });
  });
  it("persists RSS counts in existing execution metadata only for RSS", () => {
    const telemetry = { rssFeedDiagnostics: diagnostic, targetItemCount: 4, collectedItemCount: 1,
      acceptedItemCount: 1, outsideWindowItemCount: 0, pageCount: 1,
      paginationDuplicateItemCount: 0, paginationStopReason: "single_page" as const, rateLimitEventCount: 0 };
    const params = { sourceQuery: { mode: "url" as const, query: "https://example.test/" }, telemetry,
      insertedItemCount: 0, storageDuplicateItemCount: 0 };
    expect(successfulScanCollectionExecutionMetadata({ ...params, providerKey: "rss" })).toMatchObject({ rssFeedDiagnostics: diagnostic });
    expect(successfulScanCollectionExecutionMetadata({ ...params, providerKey: "reddit" })).not.toHaveProperty("rssFeedDiagnostics");
  });
});

describe("optional RSS diagnostics cannot fail the scan", () => {
  it("ignores throwing getters and proxies", () => {
    const throwing = Object.defineProperty({}, "requestedFeeds", { get: () => { throw new Error("FAKE_SECRET"); } });
    expect(safeRssFeedDiagnostics(throwing)).toBeUndefined();
    const markerGetter = Object.defineProperty({}, "observationFailed", { get: () => { throw new Error("FAKE_SECRET"); } });
    expect(safeRssFeedDiagnostics(markerGetter)).toBeUndefined();
    expect(safeRssFeedDiagnostics(new Proxy({}, { get: () => { throw new Error("FAKE_SECRET"); } }))).toBeUndefined();
  });
  it("ignores a throwing telemetry diagnostic property", () => {
    const telemetry = Object.defineProperty({ targetItemCount: 1, collectedItemCount: 0, acceptedItemCount: 0,
      outsideWindowItemCount: 0, pageCount: 1, paginationDuplicateItemCount: 0,
      paginationStopReason: "single_page" as const, rateLimitEventCount: 0 }, "rssFeedDiagnostics",
    { get: () => { throw new Error("FAKE_SECRET"); } });
    expect(() => successfulScanCollectionExecutionMetadata({ providerKey: "rss", sourceQuery: { mode: "url", query: "https://example.test/" },
      telemetry, insertedItemCount: 0, storageDuplicateItemCount: 0 })).not.toThrow();
  });
});
