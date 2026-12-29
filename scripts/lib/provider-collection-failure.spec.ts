import { buildScanFailureMetadata } from "@social-monitor/ingestion/features/execute-scan/scan-execution-failure";
import { recordedScanFailure } from "@social-monitor/ingestion/features/execute-scan/scan-failure-recording";
import { SourceFetchError } from "@social-monitor/ingestion/ports";
import { DomainError } from "@social-monitor/shared-kernel";

import { collectionProviderFailureKind, collectionProviderFailureRetryAt, collectionProviderFailureRetryable } from "./provider-collection-failure";
import { unavailableProviderCollectionObservation } from "./provider-collection-observability";
import { runTargetedProviderCollection } from "./targeted-provider-collection";

describe("recorded provider failures in collection", () => {
  it("exposes retryability only from trusted matching provider metadata", () => {
    const nonRetryable = new SourceFetchError({ providerKey: "reddit", kind: "unknown", retryable: false, message: "synthetic" });
    const recorded = recordedScanFailure("scan", "synthetic", "dead_lettered", buildScanFailureMetadata(nonRetryable));
    expect(collectionProviderFailureRetryable(nonRetryable, "reddit")).toBe(false);
    expect(collectionProviderFailureRetryable(recorded, "reddit")).toBe(false);
    expect(collectionProviderFailureRetryable(recorded, "x-twitter")).toBeUndefined();
    expect(collectionProviderFailureRetryable(new Error("synthetic"), "reddit")).toBeUndefined();
    expect(collectionProviderFailureRetryable(recordedScanFailure("scan", "synthetic", "dead_lettered", {
      providerKey: "reddit", kind: "unknown", retryable: "false",
    }), "reddit")).toBeUndefined();
  });
  it("defers a recorded rate limit instead of immediately exhausting the retry budget", async () => {
    const sourceError = new SourceFetchError({ providerKey: "x-twitter", kind: "rate_limited",
      retryable: true, message: "limited", retryAfterMs: 900_000 });
    const failure = recordedScanFailure("scan", "provider unavailable", "dead_lettered",
      buildScanFailureMetadata(sourceError));
    const kind = collectionProviderFailureKind(failure, "x-twitter");
    let calls = 0;
    const outcomes = await runTargetedProviderCollection({
      targets: ["x-twitter"], retryBudget: 2,
      collect: async () => {
        calls += 1;
        return unavailableProviderCollectionObservation({
          targetItemCount: 250, status: "failed", targetWindowEndedAt: new Date("2026-11-30T00:00:00Z"),
          rateLimited: kind === "rate_limited", failureKind: kind,
        });
      },
      retryDisposition: (observation) => observation.slo.retryDisposition,
    });
    expect(kind).toBe("rate_limited");
    expect(calls).toBe(1);
    expect(outcomes[0]?.result.rateLimitEventCount).toBe(1);
    expect(outcomes[0]?.result.slo.retryDisposition).toBe("deferred");
  });

  it("preserves a recorded rate limit reset and retry-after for the scheduled retry", () => {
    const sourceError = new SourceFetchError({
      providerKey: "x-twitter", kind: "rate_limited", retryable: true, message: "limited",
      retryAfterMs: 900_000, rateLimitResetAt: new Date("2026-11-30T00:15:00.000Z"),
    });
    const recorded = recordedScanFailure(
      "scan", "provider unavailable", "dead_lettered", buildScanFailureMetadata(sourceError),
    );
    expect(collectionProviderFailureKind(recorded, "x-twitter")).toBe("rate_limited");
    expect(collectionProviderFailureRetryAt(
      recorded, "x-twitter", Date.parse("2026-11-30T00:00:00.000Z"),
    )).toBe(Date.parse("2026-11-30T00:15:00.000Z"));
    expect(collectionProviderFailureRetryAt(
      recorded, "reddit", Date.parse("2026-11-30T00:00:00.000Z"),
    )).toBeUndefined();
  });

  it("never retries before the later of the provider reset and retry-after signals", () => {
    const now = Date.parse("2026-11-30T00:00:00.000Z");
    const sourceError = new SourceFetchError({
      providerKey: "x-twitter",
      kind: "rate_limited",
      retryable: true,
      message: "limited",
      retryAfterMs: 120_000,
      rateLimitResetAt: new Date(now - 60_000),
    });
    const recorded = recordedScanFailure(
      "scan", "provider unavailable", "dead_lettered", buildScanFailureMetadata(sourceError),
    );
    expect(collectionProviderFailureRetryAt(recorded, "x-twitter", now)).toBe(now + 120_000);
  });

  it("fails closed when a relative cooldown cannot produce a safe timestamp", () => {
    const now = Date.parse("2026-11-30T00:00:00.000Z");
    const recorded = recordedScanFailure(
      "scan",
      "provider unavailable",
      "dead_lettered",
      {
        providerKey: "x-twitter",
        kind: "rate_limited",
        retryable: true,
        retryAfterMs: Number.MAX_SAFE_INTEGER,
        rateLimitResetAt: new Date(now - 60_000).toISOString(),
      },
    );
    expect(collectionProviderFailureRetryAt(recorded, "x-twitter", now)).toBeUndefined();
  });

  it("uses retry-after only when the reset is absent and rejects non-retryable failures", () => {
    const retryable = new SourceFetchError({
      providerKey: "x-twitter", kind: "rate_limited", retryable: true, message: "limited",
      retryAfterMs: 60_000,
    });
    const recorded = recordedScanFailure(
      "scan", "provider unavailable", "dead_lettered", buildScanFailureMetadata(retryable),
    );
    expect(collectionProviderFailureRetryAt(recorded, "x-twitter", 1_000_000)).toBe(1_060_000);
    const nonRetryable = new SourceFetchError({
      providerKey: "x-twitter", kind: "rate_limited", retryable: false, message: "limited",
      retryAfterMs: 60_000,
    });
    expect(collectionProviderFailureRetryAt(nonRetryable, "x-twitter", 1_000_000)).toBeUndefined();
    expect(collectionProviderFailureRetryAt(retryable, "reddit", 1_000_000)).toBeUndefined();
  });

  it.each(["auth_failed", "invalid_query"] as const)(
    "preserves non-retryable %s classification without scheduling a cooldown",
    (kind) => {
      const sourceError = new SourceFetchError({
        providerKey: "x-twitter",
        kind,
        retryable: false,
        message: "provider configuration failure",
        retryAfterMs: 60_000,
      });
      const recorded = recordedScanFailure(
        "scan",
        "provider configuration failure",
        "dead_lettered",
        buildScanFailureMetadata(sourceError),
      );
      expect(collectionProviderFailureKind(recorded, "x-twitter")).toBe(kind);
      expect(
        collectionProviderFailureRetryAt(recorded, "x-twitter", 1_000_000),
      ).toBeUndefined();
    },
  );

  it("keeps unavailable distinct and refuses unrelated or malformed metadata", () => {
    const unavailable = new SourceFetchError({ providerKey: "x-twitter", kind: "unavailable",
      retryable: true, message: "unavailable" });
    const failure = recordedScanFailure("scan", "unavailable", "dead_lettered",
      buildScanFailureMetadata(unavailable));
    expect(collectionProviderFailureKind(failure, "x-twitter")).toBe("unavailable");
    expect(collectionProviderFailureKind(failure, "reddit")).toBe("unknown");
    expect(collectionProviderFailureKind(new DomainError("external.dependency_unavailable", "x", {
      reason: "other", failureMetadata: { providerKey: "x-twitter", kind: "rate_limited" },
    }), "x-twitter")).toBe("unknown");
    expect(collectionProviderFailureKind(recordedScanFailure("scan", "x", "dead_lettered", {
      providerKey: "x-twitter", kind: "made_up",
    }), "x-twitter")).toBe("unknown");
  });
});
