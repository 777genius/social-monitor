import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  runCleanRealDayProviderAcquisitionPlan,
  type CleanRealDaySourceBindingTarget,
} from "./clean-real-day-provider-acquisition";
import type { CleanRealDayCollectionReport } from "./clean-real-day-collection-report";
import {
  successfulProviderCollectionObservation,
  unavailableProviderCollectionObservation,
  withProviderCollectionWindowProof,
} from "./provider-collection-observability";

type Provider = CleanRealDaySourceBindingTarget["providerKey"];
type Scan = Omit<CleanRealDayCollectionReport["scans"][number], "attemptCount">;
const providers: Provider[] = ["github-trending-page", "hacker-news", "rss", "reddit", "x-twitter"];
const end = new Date("2026-12-06T00:00:00.000Z");
const newest = new Date("2026-12-05T23:59:00.000Z");

const target = (providerKey: Provider): CleanRealDaySourceBindingTarget => ({
  tenantId: "tenant-fixture", workspaceId: "workspace-fixture", interestId: `interest-${providerKey}`,
  interestQuery: providerKey, sourceBindingId: `binding-${providerKey}`, scanPolicyId: `policy-${providerKey}`,
  providerKey, config: { maxItems: 10 },
  sourceQuery: { mode: providerKey === "github-trending-page" ? "listing" : "search", query: providerKey },
});

const scan = (providerKey: Provider, failed: boolean): Scan => ({
  providerKey, bindingFingerprint: "fixture", acquisitionMode: "live_collection",
  status: failed ? "failed" : "succeeded", fetched: failed ? 0 : 10,
  inserted: failed ? 0 : 10, projected: failed ? 0 : 10, skippedDuplicates: 0, warningCount: 0,
  observability: failed
    ? unavailableProviderCollectionObservation({ targetItemCount: 10, status: "failed",
        rateLimited: true, failureKind: "rate_limited", targetWindowEndedAt: end })
    : successfulProviderCollectionObservation({
        telemetry: { targetItemCount: 10, collectedItemCount: 10, acceptedItemCount: 10,
          outsideWindowItemCount: 0, pageCount: 1, paginationDuplicateItemCount: 0,
          paginationStopReason: "target_items", rateLimitEventCount: 0,
          oldestAcceptedPublishedAt: newest, newestAcceptedPublishedAt: newest },
        fetched: 10, inserted: 10, storageDuplicates: 0, targetWindowEndedAt: end,
      }),
  ...(failed ? { failureFingerprint: "fixture-failure" } : {}),
});

describe("provider outage through acquisition and native partial policy", () => {
  it.each(providers)("keeps the other providers runnable when %s is rate limited", async (failed) => {
    // Put the failing provider first so successful later calls are exercised.
    const ordered = [failed, ...providers.filter((provider) => provider !== failed)];
    const calls: Provider[] = [];
    const scans = await runCleanRealDayProviderAcquisitionPlan({
      targets: ordered.map(target), closedRequestedUtcDay: false, waitForXReadiness: false,
      singleAttempt: true,
      collectLive: async (item) => { calls.push(item.providerKey); return scan(item.providerKey, item.providerKey === failed); },
      collectDurableSnapshot: async () => { throw new Error("unexpected durable path"); },
    });
    expect(calls).toEqual(ordered);
    expect(scans.filter((item) => item.status === "succeeded")).toHaveLength(4);
    const observed = scans.map((item) => ({ ...item, observability: withProviderCollectionWindowProof({
      observation: item.observability, windowItemCount: item.providerKey === failed ? 79 : 10,
      newestPublishedAt: newest, targetWindowEndedAt: end,
    }) }));
    expect(observed.find((item) => item.providerKey === failed)?.observability).toMatchObject({
      failureKind: "rate_limited", coverageState: "degraded", slo: { evaluatedItemCount: 79 },
    });

    const directory = mkdtempSync(join(tmpdir(), "TEST-collection-outage-"));
    try {
      const policy = join(directory, "usr/local/sbin/social-monitor-posts-provider-policy.sh");
      mkdirSync(join(directory, "usr/local/sbin"), { recursive: true });
      writeFileSync(policy, readFileSync(resolve("ops/deploy/collector-coordination/test-fixtures/provider-outage-preimage.sh")));
      const artifact = join(directory, "synthetic.json");
      writeFileSync(artifact, JSON.stringify({ schemaVersion: 1,
        artifactFormat: "reader-summary-clean-real-day-collection-v1",
        generatedBy: "npm run run:reader-summary-clean-real-day-collection",
        run: { collectionDate: "2026-12-05" }, blockingPassed: false, model: { liveNetwork: true },
        inputs: { providerKeys: providers }, qualityGates: { everyRequestedProviderSucceeded: false,
          partialProviderCoverageIsExplicit: true },
        targetWindow: { providerCounts: Object.fromEntries(providers.map((p) => [p, p === failed ? 79 : 10])) },
        scans: observed,
      }));
      const classify = () => spawnSync("bash", ["-c", 'source "$1"; partial_artifact "$2" 2026-12-05 current-slot',
        "fixture", policy, artifact], { stdio: "ignore" }).status;
      expect(classify()).not.toBe(0);
      const patch = readFileSync(resolve("docs/operations/collection-20261218/provider-degraded-coverage.patch"), "utf8")
        .split("--- a/usr/local/sbin/social-monitor-posts-once\n")[0]!;
      execFileSync("patch", ["--batch", "--fuzz=0", "-p1"], { cwd: directory, input: patch, stdio: ["pipe", "ignore", "ignore"] });
      expect(classify()).toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
