import { tenantId, workspaceId } from "@social-monitor/shared-kernel";
import type { RssClientPort } from "./rss-client.port";
import { RssSourceProvider } from "./rss-source.provider";
import { RssEntityEvidenceError } from "./rss-xml-entity-evidence";
import { captureRssFeedDiagnostics } from "./rss-feed-diagnostics";
import { buildSourceFetchTelemetry } from "../source-fetch-result-assembly";
import { successfulScanCollectionExecutionMetadata } from "../../../features/execute-scan/scan-collection-execution-metadata";

describe("RSS aggregate diagnostics", () => {
  it("isolates diagnostic failures from scan behavior", () => {
    const value = captureRssFeedDiagnostics(() => { throw new Error("FAKE_SECRET"); });
    expect(value).toEqual({ observationFailed: 1 });
    expect(JSON.stringify(value)).not.toContain("FAKE_SECRET");
  });
  it("propagates a failed observation without changing the scan", async () => {
    let throwOnObservation = false;
    const readFeed = jest.fn(async () => Object.defineProperty({ items: [{ guid: "one", title: "Synthetic",
      link: "https://example.test/item", publishedAt: new Date("2026-11-30T12:00:00Z") }] }, "notModified", {
      get() { if (throwOnObservation) throw new Error("FAKE_SECRET"); return false; },
    }));
    const provider = new RssSourceProvider({ readFeed });
    const context = { tenantId: tenantId("tenant-1"), workspaceId: workspaceId("workspace-1"),
      sourceBindingId: "binding-1", scanJobId: "job-1", correlationId: "correlation-1", config: {} };
    const query = { mode: "url" as const, query: "https://example.test/feed" };
    const plan = provider.planScan(query, context);
    const baseline = await provider.scan(plan, context);
    throwOnObservation = true;
    const failed = await provider.scan(plan, context);
    expect(baseline.items).toHaveLength(1);
    expect(failed.items).toEqual(baseline.items);
    expect(failed.nextCursor).toEqual(baseline.nextCursor);
    expect(failed.warnings).toEqual(baseline.warnings);
    expect(readFeed).toHaveBeenCalledTimes(2);
    expect(failed.rssFeedDiagnostics).toEqual({ observationFailed: 1 });
    const telemetry = buildSourceFetchTelemetry({ context, filteredResult: failed, scanned: {
      result: failed, targetItemCount: 30, pageCount: 1, paginationDuplicateItemCount: 0,
      paginationStopReason: "single_page", rateLimitEventCount: 0,
    } });
    const persisted = successfulScanCollectionExecutionMetadata({ providerKey: "rss", sourceQuery: query,
      telemetry, insertedItemCount: 0, storageDuplicateItemCount: 0 });
    expect(persisted?.rssFeedDiagnostics).toEqual({ observationFailed: 1 });
    expect(JSON.stringify(persisted)).not.toContain("FAKE_SECRET");
  });
  it("retains bounded overflow through fetch assembly and persisted metadata", async () => {
    const client: RssClientPort = { async readFeed() { return { items: [] }; } };
    const provider = new RssSourceProvider(client);
    const context = { tenantId: tenantId("tenant-1"), workspaceId: workspaceId("workspace-1"),
      sourceBindingId: "binding-1", scanJobId: "job-1", correlationId: "correlation-1", config: {} };
    const query = { mode: "url" as const, query: "https://example.test/feed" };
    const result = await provider.scan(provider.planScan(query, context), context);
    const large = { ...result, rssFeedDiagnostics: { requestedFeeds: 1_000_001, failedFeeds: 1_000_000,
      notModifiedFeeds: 0, emptyFeeds: 1, feedsWithItems: 0, truncatedFeeds: 0,
      rejectedEntries: 1_000_001, limitWarnings: 0, normalizationWarnings: 0,
      historicalWarnings: 0, recencyWarnings: 0, entityWarnings: 0 } };
    const telemetry = buildSourceFetchTelemetry({ context, filteredResult: large, scanned: {
      result: large, targetItemCount: 30, pageCount: 1, paginationDuplicateItemCount: 0,
      paginationStopReason: "single_page", rateLimitEventCount: 0,
    } });
    const persisted = successfulScanCollectionExecutionMetadata({ providerKey: "rss", sourceQuery: query,
      telemetry, insertedItemCount: 0, storageDuplicateItemCount: 0 });
    expect(persisted?.rssFeedDiagnostics).toEqual(telemetry.rssFeedDiagnostics);
    expect(persisted?.rssFeedDiagnostics).toMatchObject({ requestedFeeds: 1_000_000,
      rejectedEntries: 1_000_000, overflowedCounters: ["requestedFeeds", "rejectedEntries"] });
  });
  it("counts entity failures on one feed without dropping a successful feed", async () => {
    const client: RssClientPort = { async readFeed(url) {
      if (url.includes("entity")) throw new RssEntityEvidenceError();
      return { items: [] };
    } };
    const provider = new RssSourceProvider(client);
    const context = { tenantId: tenantId("tenant-1"), workspaceId: workspaceId("workspace-1"),
      sourceBindingId: "binding-1", scanJobId: "job-1", correlationId: "correlation-1",
      config: { extraFeedUrls: ["https://example.test/entity?token=FAKE_SECRET"] } };
    const query = { mode: "url" as const, query: "https://example.test/ok" };
    const result = await provider.scan(provider.planScan(query, context), context);
    expect(result.rssFeedDiagnostics).toMatchObject({ requestedFeeds: 2, failedFeeds: 1, emptyFeeds: 1, entityWarnings: 1 });
    expect(JSON.stringify(result.rssFeedDiagnostics)).not.toContain("FAKE_SECRET");
  });
  it("counts distinct outcomes without retaining a URL or exception text", async () => {
    const client: RssClientPort = {
      async readFeed(url) {
        if (url.includes("failed")) throw new Error("FAKE_SECRET from source");
        if (url.includes("unchanged")) return { items: [], notModified: true };
        if (url.includes("empty")) return { items: [], rejectedEntries: 2 };
        return { items: [{ guid: "fake", title: "Synthetic", link: "https://example.test/item", publishedAt: new Date("2026-11-30T12:00:00Z") }], truncated: true };
      },
    };
    const provider = new RssSourceProvider(client);
    const context = {
      tenantId: tenantId("tenant-1"), workspaceId: workspaceId("workspace-1"),
      sourceBindingId: "binding-1", scanJobId: "job-1", correlationId: "correlation-1",
      config: { extraFeedUrls: ["https://example.test/failed?token=FAKE_SECRET", "https://example.test/unchanged", "https://example.test/empty"] },
    };
    const query = { mode: "url" as const, query: "https://example.test/items" };
    const result = await provider.scan(provider.planScan(query, context), context);
    expect(result.rssFeedDiagnostics).toEqual({ requestedFeeds: 4, failedFeeds: 1,
      notModifiedFeeds: 1, emptyFeeds: 1, feedsWithItems: 1, truncatedFeeds: 1,
      rejectedEntries: 2, limitWarnings: 1, normalizationWarnings: 0, historicalWarnings: 0,
      recencyWarnings: expect.any(Number), entityWarnings: 0 });
    const diagnostic = JSON.stringify(result.rssFeedDiagnostics);
    expect(diagnostic).not.toContain("FAKE_SECRET");
    expect(diagnostic).not.toContain("example.test");
    const telemetry = buildSourceFetchTelemetry({ context, filteredResult: result, scanned: {
      result, targetItemCount: 30, pageCount: 1, paginationDuplicateItemCount: 0,
      paginationStopReason: "single_page", rateLimitEventCount: 0,
    } });
    const persisted = successfulScanCollectionExecutionMetadata({ providerKey: "rss", sourceQuery: query,
      telemetry, insertedItemCount: 0, storageDuplicateItemCount: 0 });
    expect(persisted?.rssFeedDiagnostics).toEqual(result.rssFeedDiagnostics);
    expect(JSON.stringify(persisted)).not.toContain("FAKE_SECRET");
    expect(JSON.stringify(persisted)).not.toContain("example.test");
    const injected = { ...result, rssFeedDiagnostics: { ...result.rssFeedDiagnostics!,
      url: "https://example.test/?token=FAKE_SECRET", rawError: "FAKE_SECRET" } };
    const scrubbed = buildSourceFetchTelemetry({ context, filteredResult: result, scanned: {
      result: injected, targetItemCount: 30, pageCount: 1, paginationDuplicateItemCount: 0,
      paginationStopReason: "single_page", rateLimitEventCount: 0,
    } });
    expect(scrubbed.rssFeedDiagnostics).toEqual(result.rssFeedDiagnostics);
    expect(JSON.stringify(scrubbed)).not.toContain("FAKE_SECRET");
  });
});
