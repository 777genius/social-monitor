import {
  configuredProviderCollectionTargetItemCount,
  durableSnapshotReuseProviderCollectionObservation,
  providerCollectionFreshnessReferenceAt,
  successfulProviderCollectionObservation,
  unavailableProviderCollectionObservation,
  withProviderCollectionWindowProof,
} from "./provider-collection-observability";

describe("provider collection observability", () => {
  it("builds complete structured telemetry for a successful scan", () => {
    const observation = successfulProviderCollectionObservation({
      telemetry: {
        targetItemCount: 20,
        collectedItemCount: 22,
        acceptedItemCount: 20,
        outsideWindowItemCount: 2,
        pageCount: 2,
        paginationDuplicateItemCount: 3,
        paginationStopReason: "target_items",
        rateLimitEventCount: 0,
        oldestAcceptedPublishedAt: new Date("2026-07-09T02:00:00.000Z"),
        newestAcceptedPublishedAt: new Date("2026-07-09T22:00:00.000Z"),
      },
      fetched: 20,
      inserted: 16,
      storageDuplicates: 4,
      targetWindowEndedAt: new Date("2026-07-10T00:00:00.000Z"),
    });

    expect(observation).toMatchObject({
      targetItemCount: 20,
      collectedItemCount: 22,
      acceptedItemCount: 20,
      insertedItemCount: 16,
      outsideWindowItemCount: 2,
      paginationDuplicateItemCount: 3,
      storageDuplicateItemCount: 4,
      totalDuplicateItemCount: 7,
      pageCount: 2,
      paginationStopReason: "target_items",
      rateLimitEventCount: 0,
      coverageState: "complete",
      freshness: { lagToWindowEndSeconds: 7200 },
    });
  });

  it.each([0, 100])("keeps explicit incompleteness separate from v1 SLO coverage (accepted=%s)", (accepted) => {
    const endedAt = new Date("2026-07-10T00:00:00.000Z");
    const observation = successfulProviderCollectionObservation({
      telemetry: { collectionComplete: false, backfillPending: false, targetItemCount: 20,
        collectedItemCount: accepted, acceptedItemCount: accepted, outsideWindowItemCount: 0,
        pageCount: 1, paginationDuplicateItemCount: 0, paginationStopReason: "single_page",
        rateLimitEventCount: 0, newestAcceptedPublishedAt: new Date("2026-07-09T23:59:00Z") },
      fetched: accepted, inserted: accepted, storageDuplicates: 0, targetWindowEndedAt: endedAt,
    });
    expect(observation.collectionComplete).toBe(false);
    expect(observation.coverageState).toBe(accepted === 0 ? "unavailable" : "complete");
    const final = withProviderCollectionWindowProof({ observation: JSON.parse(JSON.stringify(observation)),
      windowItemCount: 100, newestPublishedAt: new Date("2026-07-09T23:59:00Z"), targetWindowEndedAt: endedAt });
    expect(final.slo.met).toBe(true);
    expect(final.coverageState).toBe("complete");
    expect(final.collectionComplete).toBe(false);
  });

  it("marks partial rate-limited scans as degraded", () => {
    const observation = successfulProviderCollectionObservation({
      telemetry: {
        targetItemCount: 20,
        collectedItemCount: 8,
        acceptedItemCount: 8,
        outsideWindowItemCount: 0,
        pageCount: 1,
        paginationDuplicateItemCount: 0,
        paginationStopReason: "partial_retryable_failure",
        rateLimitEventCount: 1,
      },
      fetched: 8,
      inserted: 8,
      storageDuplicates: 0,
      targetWindowEndedAt: new Date("2026-07-10T00:00:00.000Z"),
    });

    expect(observation.coverageState).toBe("degraded");
  });

  it("keeps failed provider targets explicit", () => {
    expect(
      unavailableProviderCollectionObservation({
        targetItemCount: 25,
        status: "failed",
        rateLimited: true,
        failureKind: "rate_limited",
        targetWindowEndedAt: new Date("2026-07-10T00:00:00.000Z"),
      }),
    ).toMatchObject({
      targetItemCount: 25,
      coverageState: "unavailable",
      paginationStopReason: "failed",
      rateLimitEventCount: 1,
      failureKind: "rate_limited",
      slo: expect.objectContaining({
        met: false,
        retryDisposition: "deferred",
      }),
    });
  });

  it.each([0, 5, 10, 20])("retains a failed scan state with %i previously collected posts", (count) => {
    const endedAt = new Date("2026-07-10T00:00:00.000Z");
    const observation = unavailableProviderCollectionObservation({ targetItemCount: 10, status: "failed",
      failureKind: "unknown", targetWindowEndedAt: endedAt });
    const final = withProviderCollectionWindowProof({ observation, windowItemCount: count,
      newestPublishedAt: new Date("2026-07-09T23:59:00.000Z"), targetWindowEndedAt: endedAt });
    expect(final.coverageState).toBe(count === 0 ? "unavailable" : "partial");
    expect(final.paginationStopReason).toBe("failed");
    expect(final.slo.evaluatedItemCount).toBe(count);
  });

  it("reads the configured adaptive target for failed scans", () => {
    expect(
      configuredProviderCollectionTargetItemCount({
        adaptivePagination: { enabled: true, targetItems: 80 },
        maxItems: 20,
      }),
    ).toBe(80);
  });

  it("uses authoritative window proof after a cursor retry", () => {
    const observation = successfulProviderCollectionObservation({
      telemetry: {
        targetItemCount: 100,
        collectedItemCount: 24,
        acceptedItemCount: 24,
        outsideWindowItemCount: 0,
        pageCount: 1,
        paginationDuplicateItemCount: 0,
        paginationStopReason: "no_next_cursor",
        rateLimitEventCount: 0,
        newestAcceptedPublishedAt: new Date("2026-07-09T22:00:00.000Z"),
      },
      fetched: 24,
      inserted: 24,
      storageDuplicates: 0,
      targetWindowEndedAt: new Date("2026-07-10T00:00:00.000Z"),
    });

    const final = withProviderCollectionWindowProof({
      observation,
      windowItemCount: 100,
      newestPublishedAt: new Date("2026-07-09T23:00:00.000Z"),
      targetWindowEndedAt: new Date("2026-07-10T00:00:00.000Z"),
    });

    expect(final.coverageState).toBe("complete");
    expect(final.slo).toMatchObject({
      met: true,
      targetItemCount: 100,
      evaluatedItemCount: 100,
    });
    expect(final.freshness).toEqual({
      newestAcceptedPublishedAt: "2026-07-09T23:00:00.000Z",
      lagToWindowEndSeconds: 3600,
    });
  });

  it("caps current-day freshness at the observed part of the window", () => {
    expect(
      providerCollectionFreshnessReferenceAt({
        observedAt: new Date("2026-07-09T12:00:00.000Z"),
        targetWindowEndedAt: new Date("2026-07-10T00:00:00.000Z"),
      }),
    ).toEqual(new Date("2026-07-09T12:00:00.000Z"));
  });

  it("keeps the full window boundary once the requested day is closed", () => {
    expect(
      providerCollectionFreshnessReferenceAt({
        observedAt: new Date("2026-07-10T00:05:00.000Z"),
        targetWindowEndedAt: new Date("2026-07-10T00:00:00.000Z"),
      }),
    ).toEqual(new Date("2026-07-10T00:00:00.000Z"));
  });

  it("labels durable reuse without claiming a fetch, page, insert, or retry", () => {
    const observation = durableSnapshotReuseProviderCollectionObservation({
      itemCount: 10,
      newestPublishedAt: new Date("2026-07-09T23:59:00.000Z"),
      targetWindowEndedAt: new Date("2026-07-10T00:00:00.000Z"),
    });

    expect(observation).toMatchObject({
      acquisitionMode: "durable_snapshot_reuse",
      targetItemCount: 10,
      collectedItemCount: 0,
      acceptedItemCount: 10,
      insertedItemCount: 0,
      pageCount: 0,
      paginationStopReason: "durable_snapshot_reuse",
      rateLimitEventCount: 0,
      freshness: {
        newestAcceptedPublishedAt: "2026-07-09T23:59:00.000Z",
        lagToWindowEndSeconds: 60,
      },
    });
  });
});
