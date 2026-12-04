import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { SourceFetchTelemetry } from "@social-monitor/ingestion/ports";
import {
  successfulProviderCollectionObservation,
  withProviderCollectionWindowProof,
  type ProviderCollectionObservation,
} from "./provider-collection-observability";
import { evaluateProductionProviderCollectionState } from "./production-collection-quality-policy";

const day = "2026-07-09";
const endedAt = new Date("2026-07-10T00:00:00.000Z");
const newest = new Date("2026-07-09T23:59:00.000Z");

describe("v1 X artifact and recorded host coverage contract", () => {
  it.each([undefined, true, false])(
    "keeps provider completeness %s independent through producer, window and product state",
    (complete) => {
      const first = observe(telemetry(complete));
      const final = windowProof(JSON.parse(JSON.stringify(first)) as ProviderCollectionObservation);
      for (const observation of [first, final]) {
        expect(observation.slo.met).toBe(true);
        expect(observation.coverageState).toBe("complete");
        expect(observation.collectionComplete).toBe(complete);
        expect(Object.hasOwn(observation, "collectionComplete")).toBe(complete !== undefined);
        expect(recordedHostAccepts(observation)).toBe(true);
      }
      const state = productState(final);
      expect(state.state).toBe(complete === false ? "partial" : "complete");
      expect(state.collectionComplete).toBe(complete);
      expect(Object.hasOwn(state, "collectionComplete")).toBe(complete !== undefined);
      // The existing volume/freshness acceptance threshold does not certify a full provider range.
      expect(state.policy).toBe("accepted");
    },
  );

  it.each([undefined, true, false])("does not let completeness %s override rate-limit SLO", (complete) => {
    const observation = observe({ ...telemetry(complete), rateLimitEventCount: 1 });
    expect(observation.slo.met).toBe(false);
    expect(observation.coverageState).toBe("degraded");
    expect(recordedHostAccepts(observation)).toBe(true);
    expect(productState(observation).state).toBe("partial");
  });

  it("rejects contradictory v1 coverage and SLO against the actual recorded predicate", () => {
    const observation = observe(telemetry(false));
    expect(recordedHostAccepts({ ...observation, coverageState: "partial" })).toBe(false);
    expect(recordedHostAccepts({
      ...observation, slo: { ...observation.slo, met: false },
    })).toBe(false);
  });

  it.each([null, "false", 0, {}, []].map((value) => [value]))("rejects malformed completeness %j before treating evidence as complete", (value) => {
    const malformedTelemetry = { ...telemetry(), collectionComplete: value } as unknown as SourceFetchTelemetry;
    const malformedObservation = {
      ...observe(telemetry()), collectionComplete: value,
    } as unknown as ProviderCollectionObservation;
    expect(() => observe(malformedTelemetry)).toThrow("completeness must be a boolean or absent");
    expect(() => windowProof(malformedObservation)).toThrow("completeness must be a boolean or absent");
    expect(() => productState(malformedObservation)).toThrow("completeness must be a boolean or absent");
  });
});

function telemetry(complete?: boolean): SourceFetchTelemetry {
  return {
    ...(complete === undefined ? {} : { collectionComplete: complete }),
    targetItemCount: 20, collectedItemCount: 20, acceptedItemCount: 20,
    outsideWindowItemCount: 0, pageCount: 1, paginationDuplicateItemCount: 0,
    paginationStopReason: "target_items", rateLimitEventCount: 0,
    newestAcceptedPublishedAt: newest,
  };
}

function observe(value: SourceFetchTelemetry) {
  return successfulProviderCollectionObservation({
    telemetry: value, fetched: 20, inserted: 20, storageDuplicates: 0,
    targetWindowEndedAt: endedAt,
  });
}

function windowProof(observation: ProviderCollectionObservation) {
  return withProviderCollectionWindowProof({
    observation, windowItemCount: 20, newestPublishedAt: newest, targetWindowEndedAt: endedAt,
  });
}

function scan(observation: ProviderCollectionObservation) {
  return {
    providerKey: "x-twitter" as const, status: "succeeded" as const,
    acquisitionMode: "live_collection" as const, bindingFingerprint: "abcdef12",
    attemptCount: 1, fetched: 20, inserted: 20, projected: 20,
    skippedDuplicates: 0, warningCount: 0, observability: observation,
  };
}

function productState(observation: ProviderCollectionObservation) {
  return evaluateProductionProviderCollectionState({
    collectionDate: day, closedRequestedUtcDay: true,
    scan: scan(observation), targetWindowItemCount: 20,
  });
}

function recordedHostAccepts(observation: ProviderCollectionObservation): boolean {
  // Execute the reviewed historical predicate, including its own helpers. This is
  // coverage-contract evidence, not the complete or currently installed host validator.
  const patch = readFileSync(resolve(__dirname,
    "../../docs/operations/collection-20261106/20261109-partial-recovery.patch"), "utf8").split("\n");
  const start = patch.indexOf('+    def nonnegative_integer: type == "number" and . >= 0 and floor == .;');
  const end = patch.indexOf("+    def unavailable_provider($report; $provider):");
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const lines = patch.slice(start, end);
  expect(lines.every((line) => line.startsWith("+"))).toBe(true);
  const predicate = lines.map((line) => line.slice(1)).join("\n") +
    "\n. as $report | .scans[0] | scan_passes($report)";
  const report = {
    run: { completedAt: endedAt.toISOString() },
    inputs: { targetPublishedWindow: {
      startInclusive: `${day}T00:00:00.000Z`, endExclusive: endedAt.toISOString(),
    } },
    targetWindow: {
      providerCounts: { "x-twitter": 20 },
      newestItemAtByProvider: { "x-twitter": newest.toISOString() },
    },
    scans: [scan(observation)],
  };
  const result = spawnSync("jq", ["--arg", "coverage", "partial", "--arg", "mode", "current-slot",
    "--argjson", "expected", '["x-twitter"]', predicate], {
    input: JSON.stringify(report), encoding: "utf8", timeout: 5_000, maxBuffer: 65_536,
  });
  expect(result.status).toBe(0);
  expect(["true", "false"]).toContain(result.stdout.trim());
  return result.stdout.trim() === "true";
}
