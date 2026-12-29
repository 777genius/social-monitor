import {
  defaultCleanRealDayCollectionProviderKeys,
  type CleanRealDayCollectionProviderKey,
} from "./clean-real-day-collection-report";
import {
  githubTrendingDurableSnapshotBindingFingerprint,
  githubTrendingDurableSnapshotProofPassesInvariants,
  type GitHubTrendingDurableSnapshotProof,
} from "./github-trending-durable-snapshot-reuse";
import {
  assertProviderCollectionCompleteness,
  type ProviderCollectionObservation,
} from "./provider-collection-observability";

export const productionCollectionThresholds = {
  githubTrendingFeedItems: 10,
  xTwitterVisibleFeedItems: 20,
  xTwitterCollectedFeedItems: 20,
  xCollectorCompletedRunRatePercent: 80,
  xCollectorUsableRunRatePercent: 80,
} as const;

export type ProviderScanProof = {
  readonly providerKey: CleanRealDayCollectionProviderKey;
  readonly bindingFingerprint?: string;
  readonly status: "succeeded" | "failed" | "skipped";
  readonly executionState?: "unknown";
  readonly acquisitionMode?: "live_collection" | "durable_snapshot_reuse";
  readonly observability: ProviderCollectionObservation;
  readonly durableSnapshotProof?: GitHubTrendingDurableSnapshotProof;
  readonly failureFingerprint?: string;
};

export type ProductionProviderCollectionState = {
  readonly collectionComplete?: boolean;
  readonly state: "complete" | "partial" | "unavailable";
  readonly evidence:
    | "live_collection"
    | "exact_day_durable_snapshot"
    | "explicit_unavailable"
    | "invalid";
  readonly policy: "accepted" | "blocking";
  readonly reasonCodes: readonly string[];
  readonly retryDisposition: "none" | "immediate" | "deferred";
};

export const evaluateProductionProviderCollectionState = (params: {
  readonly collectionDate: string;
  readonly closedRequestedUtcDay: boolean;
  readonly scan: ProviderScanProof;
  readonly targetWindowItemCount: number;
}): ProductionProviderCollectionState => {
  const { scan } = params;
  const collectionComplete = scan.observability.collectionComplete;
  assertProviderCollectionCompleteness(collectionComplete);
  const explicitUnavailable =
    scan.executionState !== "unknown" &&
    scan.status !== "succeeded" &&
    scan.observability.coverageState === "unavailable" &&
    scan.observability.slo.reasons.includes("provider_unavailable") &&
    typeof scan.failureFingerprint === "string" &&
    scan.failureFingerprint.length > 0;
  const explicitGitHubUnavailable =
    scan.executionState !== "unknown" &&
    params.closedRequestedUtcDay &&
    params.targetWindowItemCount === 0 &&
    isExplicitGitHubUnavailable(scan);
  const exactClosedDayGitHubEvidence =
    scan.providerKey !== "github-trending-page" ||
    !params.closedRequestedUtcDay ||
    (scan.acquisitionMode === "durable_snapshot_reuse" &&
      scan.durableSnapshotProof?.requestedUtcDay === params.collectionDate);
  const accepted =
    explicitGitHubUnavailable ||
    (params.targetWindowItemCount > 0 &&
      exactClosedDayGitHubEvidence &&
      providerMeetsProductionBlockingPolicy(scan));
  const acceptedExactDayDurableGitHubSnapshot =
    accepted &&
    params.closedRequestedUtcDay &&
    scan.providerKey === "github-trending-page" &&
    scan.acquisitionMode === "durable_snapshot_reuse" &&
    scan.durableSnapshotProof?.requestedUtcDay === params.collectionDate;
  const state =
    scan.status !== "succeeded" ||
    scan.observability.coverageState === "unavailable" ||
    params.targetWindowItemCount <= 0
      ? "unavailable"
      : collectionComplete === false
        ? "partial"
        : acceptedExactDayDurableGitHubSnapshot ||
          scan.observability.coverageState === "complete"
        ? "complete"
        : "partial";
  const reasonCodes = new Set<string>(scan.observability.slo.reasons);
  if (scan.executionState === "unknown") reasonCodes.add("execution_outcome_unknown");
  if (params.targetWindowItemCount <= 0) {
    reasonCodes.add("target_window_empty");
  }
  if (!exactClosedDayGitHubEvidence) {
    reasonCodes.add("github_exact_day_durable_evidence_missing");
  }
  if (!accepted && reasonCodes.size === 0) {
    reasonCodes.add("blocking_policy_not_met");
  }

  return {
    ...(collectionComplete === undefined ? {} : { collectionComplete }),
    state,
    evidence: explicitUnavailable
      ? "explicit_unavailable"
      : scan.acquisitionMode === "durable_snapshot_reuse" &&
          scan.durableSnapshotProof?.requestedUtcDay === params.collectionDate
        ? "exact_day_durable_snapshot"
        : scan.acquisitionMode === "live_collection"
          ? "live_collection"
          : "invalid",
    policy: accepted ? "accepted" : "blocking",
    reasonCodes: [...reasonCodes],
    retryDisposition: accepted || scan.executionState === "unknown"
      ? "none"
      : scan.observability.slo.retryDisposition,
  };
};

export const recalculateProductionBlockingPolicyGates = (
  qualityGates: Readonly<Record<string, boolean>>,
  scans: readonly ProviderScanProof[],
  targetWindowProviderCounts: Readonly<Record<string, number>>,
): Record<string, boolean> => {
  const transparentPartialInput =
    explicitGitHubUnavailableIsTransparentPartialDailyInput({
      requestedProviderKeys: scans.map((scan) => scan.providerKey),
      scans,
      targetWindowProviderCounts,
    });
  const preservedGates = Object.fromEntries(
    Object.entries(qualityGates).filter(
      ([key]) =>
        key !== "everyRequestedProviderSucceeded" &&
        key !== "everyRequestedProviderHasTargetItems" &&
        key !== "everyRequestedProviderMeetsCollectionSlo" &&
        key !== "everyRequestedProviderMeetsBlockingCoveragePolicy" &&
        key !== "durableSnapshotProofMatchesRequestedDay",
    ),
  );

  return {
    ...preservedGates,
    everyRequestedProviderSucceeded:
      scans.every((scan) => scan.executionState !== "unknown" && scan.status === "succeeded") ||
      transparentPartialInput,
    everyRequestedProviderHasTargetItems:
      scans.every(
        (scan) => (targetWindowProviderCounts[scan.providerKey] ?? 0) > 0,
      ) || transparentPartialInput,
    everyRequestedProviderMeetsBlockingCoveragePolicy:
      scans.every(providerMeetsProductionBlockingPolicy) ||
      transparentPartialInput,
    durableSnapshotProofMatchesRequestedDay:
      qualityGates.durableSnapshotProofMatchesRequestedDay === true ||
      transparentPartialInput,
  };
};

export const explicitGitHubUnavailableIsTransparentPartialDailyInput =
  (params: {
    readonly requestedProviderKeys: readonly CleanRealDayCollectionProviderKey[];
    readonly scans: readonly ProviderScanProof[];
    readonly targetWindowProviderCounts: Readonly<Record<string, number>>;
  }): boolean => {
    if (
      !hasEveryDailyProviderExactlyOnce(params.requestedProviderKeys) ||
      !hasEveryDailyProviderExactlyOnce(
        params.scans.map((scan) => scan.providerKey),
      ) ||
      (params.targetWindowProviderCounts["github-trending-page"] ?? 0) !== 0
    ) {
      return false;
    }

    const github = onlyScanFor(params.scans, "github-trending-page");
    if (github === undefined || !isExplicitGitHubUnavailable(github)) {
      return false;
    }

    return nonGitHubDailyProviderKeys.every((providerKey) => {
      const scan = onlyScanFor(params.scans, providerKey);
      return (
        scan !== undefined &&
        (params.targetWindowProviderCounts[providerKey] ?? 0) > 0 &&
        providerMeetsProductionBlockingPolicy(scan)
      );
    });
  };

export const providerMeetsProductionBlockingPolicy = (
  scan: ProviderScanProof,
): boolean => {
  assertProviderCollectionCompleteness(scan.observability.collectionComplete);
  if (scan.executionState === "unknown" || scan.status !== "succeeded") {
    return false;
  }

  const observation = scan.observability;
  const target = observation.targetItemCount;
  if (target === null || target <= 0) {
    return false;
  }

  if (scan.providerKey === "github-trending-page") {
    if (
      (scan.acquisitionMode ?? observation.acquisitionMode) ===
      "durable_snapshot_reuse"
    ) {
      return (
        scan.acquisitionMode === "durable_snapshot_reuse" &&
        scan.bindingFingerprint ===
          githubTrendingDurableSnapshotBindingFingerprint(
            scan.durableSnapshotProof?.group.sourceBindingId ?? "",
          ) &&
        githubTrendingDurableSnapshotProofPassesInvariants(
          scan.durableSnapshotProof,
        ) &&
        scan.durableSnapshotProof?.group.publishedAt ===
          observation.freshness.newestAcceptedPublishedAt &&
        observation.acquisitionMode === "durable_snapshot_reuse" &&
        observation.targetItemCount ===
          productionCollectionThresholds.githubTrendingFeedItems &&
        observation.collectedItemCount === 0 &&
        observation.acceptedItemCount ===
          productionCollectionThresholds.githubTrendingFeedItems &&
        observation.insertedItemCount === 0 &&
        observation.outsideWindowItemCount === 0 &&
        observation.paginationDuplicateItemCount === 0 &&
        observation.storageDuplicateItemCount === 0 &&
        observation.pageCount === 0 &&
        observation.paginationStopReason === "durable_snapshot_reuse" &&
        observation.rateLimitEventCount === 0 &&
        observation.slo.evaluatedItemCount ===
          productionCollectionThresholds.githubTrendingFeedItems
      );
    }
    return (
      scan.durableSnapshotProof === undefined &&
      observation.acquisitionMode !== "durable_snapshot_reuse" &&
      observation.collectedItemCount >=
        productionCollectionThresholds.githubTrendingFeedItems &&
      observation.slo.evaluatedItemCount >=
        productionCollectionThresholds.githubTrendingFeedItems &&
      observation.outsideWindowItemCount === 0 &&
      observation.slo.reasons.every((reason) => reason === "target_shortfall")
    );
  }

  if (scan.providerKey === "hacker-news") {
    return meetsBoundedInventoryPolicy(observation, 0.7);
  }

  if (scan.providerKey === "x-twitter") {
    return (
      observation.slo.evaluatedItemCount >=
        productionCollectionThresholds.xTwitterVisibleFeedItems &&
      observation.slo.coverageRatio >= 0.8 &&
      observation.slo.reasons.every(
        (reason) =>
          reason === "target_shortfall" || reason === "rate_limited",
      )
    );
  }

  return observation.slo.met;
};

const meetsBoundedInventoryPolicy = (
  observation: ProviderCollectionObservation,
  minimumCoverageRatio: number,
): boolean =>
  observation.slo.coverageRatio >= minimumCoverageRatio &&
  observation.slo.reasons.every((reason) => reason === "target_shortfall");

export const xTargetWindowAlreadyMeetsProductionPolicy = (params: {
  readonly visibleItemCount: number;
  readonly targetItemCount: number | undefined;
  readonly newestPublishedAt: string | undefined;
  readonly targetWindowEndedAt: Date;
  readonly maxFreshnessLagSeconds?: number;
}): boolean => {
  const targetItemCount = params.targetItemCount;
  const newestPublishedAt =
    params.newestPublishedAt === undefined
      ? undefined
      : new Date(params.newestPublishedAt);
  const freshnessLagSeconds =
    newestPublishedAt === undefined ||
    !Number.isFinite(newestPublishedAt.getTime())
      ? Number.POSITIVE_INFINITY
      : Math.max(
          0,
          Math.round(
            (params.targetWindowEndedAt.getTime() -
              newestPublishedAt.getTime()) /
              1000,
          ),
        );

  return (
    targetItemCount !== undefined &&
    targetItemCount > 0 &&
    params.visibleItemCount >=
      productionCollectionThresholds.xTwitterVisibleFeedItems &&
    params.visibleItemCount / targetItemCount >= 0.8 &&
    freshnessLagSeconds <= (params.maxFreshnessLagSeconds ?? 21_600)
  );
};

const nonGitHubDailyProviderKeys = [
  "hacker-news",
  "reddit",
  "rss",
  "x-twitter",
] as const satisfies readonly CleanRealDayCollectionProviderKey[];

const hasEveryDailyProviderExactlyOnce = (
  providerKeys: readonly CleanRealDayCollectionProviderKey[],
): boolean =>
  providerKeys.length === defaultCleanRealDayCollectionProviderKeys.length &&
  defaultCleanRealDayCollectionProviderKeys.every(
    (providerKey) =>
      providerKeys.filter((candidate) => candidate === providerKey).length ===
      1,
  );

const onlyScanFor = (
  scans: readonly ProviderScanProof[],
  providerKey: CleanRealDayCollectionProviderKey,
): ProviderScanProof | undefined => {
  const matches = scans.filter((scan) => scan.providerKey === providerKey);
  return matches.length === 1 ? matches[0] : undefined;
};

const isExplicitGitHubUnavailable = (scan: ProviderScanProof): boolean => {
  const observation = scan.observability;
  const reasons = observation.slo.reasons;

  return (
    scan.providerKey === "github-trending-page" &&
    scan.executionState !== "unknown" &&
    scan.status === "failed" &&
    scan.acquisitionMode === "durable_snapshot_reuse" &&
    observation.acquisitionMode === "durable_snapshot_reuse" &&
    scan.durableSnapshotProof === undefined &&
    typeof scan.bindingFingerprint === "string" &&
    scan.bindingFingerprint.length > 0 &&
    typeof scan.failureFingerprint === "string" &&
    scan.failureFingerprint.length > 0 &&
    observation.targetItemCount ===
      productionCollectionThresholds.githubTrendingFeedItems &&
    observation.collectedItemCount === 0 &&
    observation.acceptedItemCount === 0 &&
    observation.insertedItemCount === 0 &&
    observation.outsideWindowItemCount === 0 &&
    observation.paginationDuplicateItemCount === 0 &&
    observation.storageDuplicateItemCount === 0 &&
    observation.totalDuplicateItemCount === 0 &&
    observation.pageCount === 0 &&
    observation.paginationStopReason === "failed" &&
    observation.rateLimitEventCount === 0 &&
    observation.failureKind === undefined &&
    observation.coverageState === "unavailable" &&
    observation.slo.met === false &&
    observation.slo.targetItemCount ===
      productionCollectionThresholds.githubTrendingFeedItems &&
    observation.slo.evaluatedItemCount === 0 &&
    observation.slo.coverageRatio === 0 &&
    observation.slo.freshnessLagSeconds === undefined &&
    reasons.length === 2 &&
    reasons.includes("target_shortfall") &&
    reasons.includes("provider_unavailable") &&
    observation.slo.retryDisposition === "immediate" &&
    observation.freshness.oldestAcceptedPublishedAt === undefined &&
    observation.freshness.newestAcceptedPublishedAt === undefined &&
    observation.freshness.lagToWindowEndSeconds === undefined
  );
};
