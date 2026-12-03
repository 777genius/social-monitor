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
      { ...diagnostic, rejectedEntries: 1_000_001 }, { ...diagnostic, requestedFeeds: 3 },
      { ...diagnostic, truncatedFeeds: 4 }]) expect(safeRssFeedDiagnostics(value)).toBeUndefined();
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
