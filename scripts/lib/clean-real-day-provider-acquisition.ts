import { CollectionFetchDeadline } from './collection-fetch-deadline';
import { buildProviderRegistry, xCollectorConfigured } from "./clean-real-day-source-providers";
import { collectionProviderFailureKind, collectionProviderFailureRetryable } from "./provider-collection-failure";
import { ArticleContentSourceItemEnrichmentAdapter } from "@social-monitor/ingestion/adapters/enrichment/article-content-source-item-enrichment.adapter";
import { HttpReadabilityArticleContentExtractor } from "@social-monitor/ingestion/adapters/enrichment/http-readability-article-content-extractor";
import { ConversationUnitProjectionAdapter } from "@social-monitor/conversation/adapters/ingestion/conversation-unit-projection.adapter";
import { PrismaConversationUnitRepository } from "@social-monitor/conversation/adapters/persistence/prisma/prisma-conversation-unit.repository";
import { PrismaFeedProjectionAdapter } from "@social-monitor/feed/adapters/persistence/prisma/prisma-feed-projection.adapter";
import { PrismaSourceEngagementProjectionAdapter } from "@social-monitor/feed/adapters/persistence/prisma/prisma-source-engagement-projection.adapter";
import { PrismaScanAttemptRepository } from "@social-monitor/ingestion/adapters/persistence/prisma/prisma-scan-attempt.repository";
import { PrismaScanFailureQueueAdapter } from "@social-monitor/ingestion/adapters/persistence/prisma/prisma-scan-failure-queue.adapter";
import { PrismaScanLeaseAdapter } from "@social-monitor/ingestion/adapters/persistence/prisma/prisma-scan-lease.adapter";
import { PrismaSourceItemRepository } from "@social-monitor/ingestion/adapters/persistence/prisma/prisma-source-item.repository";
import { PrismaSourceCandidateMemoryRepository } from "@social-monitor/ingestion/adapters/persistence/prisma/prisma-source-candidate-memory.repository";
import { CircuitBreakerSourceFetcherAdapter } from "@social-monitor/ingestion/adapters/source/circuit-breaker-source-fetcher.adapter";
import { RegistrySourceFetcherAdapter } from "@social-monitor/ingestion/adapters/source/registry-source-fetcher.adapter";
import { SocialResearchSourceQueryPlannerAdapter } from "@social-monitor/ingestion/adapters/source/social-research-source-query-planner.adapter";
import { ExecuteScanUseCase } from "@social-monitor/ingestion/features/execute-scan/execute-scan.use-case";
import {
  NOOP_SOURCE_CANDIDATE_MEMORY,
  noopSourceItemEnrichment,
  type SourceQuery,
  type SourceRuntimeConfig,
} from "@social-monitor/ingestion/ports";
import { InMemoryMetricsRecorder } from "@social-monitor/platform-metrics";
import { runWithTenantDatabaseAccess } from "@social-monitor/platform-persistence";
import {
  CryptoIdGenerator,
  DomainError,
  SystemClock,
  tenantId,
  workspaceId,
} from "@social-monitor/shared-kernel";

import type { PrismaIngestionWorkerConnection } from "../../apps/ingestion-worker/src/adapters/persistence/prisma-ingestion-worker-connection";
import type {
  CleanRealDayCollectionProviderKey,
  CleanRealDayCollectionReport,
} from "./clean-real-day-collection-report";
import { CleanRealDaySourceConfigReader, cleanDaySourceQuery } from "./clean-real-day-source-config-reader";
import {
  composeCollectionScanExecution,
  type CollectionScanExecution,
} from "./collection-scan-execution";
import {
  configuredProviderCollectionTargetItemCount,
  durableSnapshotReuseProviderCollectionObservation,
  providerCollectionFreshnessReferenceAt,
  successfulProviderCollectionObservation,
  unavailableProviderCollectionObservation,
} from "./provider-collection-observability";
import { selectPreferredProviderScanResult } from "./provider-scan-result-selection";
import { providerMeetsProductionBlockingPolicy } from "./production-collection-quality-policy";
import { runTargetedProviderCollection } from "./targeted-provider-collection";
import { retryScheduledXOnce, xRateLimitRetryAt } from "./scheduled-x-deferred-retry";
import {
  fingerprint,
  message,
} from "./yesterday-social-replay-support";
import {
  successfulXCollectionRetryPlanKey,
  shouldStopSuccessfulDuplicateXRetry,
  xCollectionReadinessRetryPolicy,
} from "./x-collection-retry-policy";
import {
  reuseGitHubTrendingDurableSnapshot,
  type GitHubTrendingDurableSnapshotReader,
} from "./github-trending-durable-snapshot-reuse";
import { readExistingXIdentities, XMissingOnlyFetcher, xInsertOnlyFeedTransaction } from "./x-historical-missing-only";

export type CleanRealDaySourceBindingTarget = {
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly interestId: string;
  readonly interestQuery: string;
  readonly sourceBindingId: string;
  readonly scanPolicyId: string;
  readonly providerKey: CleanRealDayCollectionProviderKey;
  readonly config: SourceRuntimeConfig;
  readonly sourceQuery: SourceQuery;
};

type ProviderScanResult = Omit<
  CleanRealDayCollectionReport["scans"][number],
  "attemptCount"
> & { readonly deferredXRetryAt?: number; readonly nonRetryable?: true };

type FeedProjectionClient = ConstructorParameters<
  typeof PrismaFeedProjectionAdapter
>[0];

type CleanRealDayFeedProjectionConnection = Pick<
  PrismaIngestionWorkerConnection,
  "feedItem" | "feedSignalBaselineSample" | "$transaction"
>;

type TransactionalFeedProjectionClient = FeedProjectionClient & {
  readonly $transaction: <Result>(
    operation: (transaction: FeedProjectionClient) => Promise<Result>,
    options: { readonly isolationLevel: "Serializable" },
  ) => Promise<Result>;
};

type AcquisitionPlanParams = {
  readonly targets: readonly CleanRealDaySourceBindingTarget[];
  readonly closedRequestedUtcDay: boolean;
  readonly collectLive: (
    target: CleanRealDaySourceBindingTarget,
  ) => Promise<ProviderScanResult>;
  readonly collectDurableSnapshot: (
    target: CleanRealDaySourceBindingTarget,
  ) => Promise<ProviderScanResult>;
  readonly waitForXReadiness: boolean;
  readonly scheduledXRetryDeadline?: number;
  readonly singleAttempt?: boolean;
  readonly failureReferenceAt?: Date;
};

export const runCleanRealDayProviderAcquisitionPlan = async (
  params: AcquisitionPlanParams,
): Promise<CleanRealDayCollectionReport["scans"]> => {
  const readiness = xCollectionReadinessRetryPolicy(
    !params.singleAttempt && params.waitForXReadiness,
  );
  const collectTarget = async (target: CleanRealDaySourceBindingTarget): Promise<ProviderScanResult> => {
    const durable = shouldReuseDurableSnapshot(target, params.closedRequestedUtcDay);
    try {
      return await (durable ? params.collectDurableSnapshot(target) : params.collectLive(target));
    } catch {
      return unknownExecution(target, durable ? "durable_snapshot_reuse" : "live_collection",
        params.failureReferenceAt ?? new Date());
    }
  };
  const outcomes = await runTargetedProviderCollection({
    targets: params.targets,
    initialConcurrency: 4,
    // Reserve a lane for other providers if a provider has many stalled bindings.
    initialGroupKey: (target) => target.providerKey,
    initialGroupLimit: 3,
    initialLaneKeys: (target) => [JSON.stringify([
      target.tenantId.toLowerCase(), target.workspaceId.toLowerCase(), target.sourceBindingId.toLowerCase(),
    ])],
    retryBudget: params.singleAttempt ? 0 : 2,
    collect: collectTarget,
    retryDisposition: (result) =>
      result.executionState === "unknown" || result.nonRetryable === true || result.acquisitionMode === "durable_snapshot_reuse" ||
      providerMeetsProductionBlockingPolicy(result) ||
      (result.status === "failed" &&
        (result.observability.failureKind === "auth_failed" ||
          result.observability.failureKind === "invalid_query"))
        ? "none"
        : result.observability.slo.retryDisposition,
    selectPreferredResult: (current, candidate) =>
      candidate.executionState === "unknown" ? candidate :
        current.executionState === "unknown" ? current : selectPreferredProviderScanResult(current, candidate),
    retryPlanKey: ({ target }) => successfulXCollectionRetryPlanKey(target),
    stopDuplicatePlanRetry: shouldStopSuccessfulDuplicateXRetry,
    readinessRetry: readiness === undefined ? undefined : { ...readiness,
      shouldRetry: (target, result) => result.executionState !== "unknown" && result.nonRetryable !== true && readiness.shouldRetry(target, result) },
  });

  let scheduledRetryUsed = false;
  const scans: CleanRealDayCollectionReport["scans"][number][] = [];
  for (const outcome of outcomes) {
    let result = outcome.result;
    let attemptCount = outcome.attempts.length;
    const latestAttempt = outcome.attempts[outcome.attempts.length - 1];
    const deferredXRetryAt = latestAttempt?.deferredXRetryAt ?? result.deferredXRetryAt;
    if (!scheduledRetryUsed && !params.singleAttempt && result.executionState !== "unknown" && latestAttempt?.executionState !== "unknown" &&
        latestAttempt?.nonRetryable !== true &&
        attemptCount < 3 &&
        outcome.target.providerKey === "x-twitter" &&
        latestAttempt?.status === "failed" && deferredXRetryAt !== undefined &&
        !params.closedRequestedUtcDay && !params.waitForXReadiness) {
      const retried = await retryScheduledXOnce({
        resetAt: deferredXRetryAt,
        deadlineAt: params.scheduledXRetryDeadline,
        collect: () => collectTarget(outcome.target),
      });
      if (retried !== undefined) {
        scheduledRetryUsed = true;
        attemptCount += 1;
        result = retried.executionState === "unknown" ? retried : selectPreferredProviderScanResult(result, retried);
      }
    }
    const reportResult = { ...result };
    delete reportResult.deferredXRetryAt;
    delete reportResult.nonRetryable;
    scans.push({
      ...reportResult,
      attemptCount,
      ...(outcome.retryStopReason === undefined ? {} : { retryStopReason: outcome.retryStopReason }),
    });
  }
  return scans;
};

const unknownExecution = (target: CleanRealDaySourceBindingTarget,
  acquisitionMode: ProviderScanResult["acquisitionMode"], targetWindowEndedAt: Date): ProviderScanResult => {
  const observation = unavailableProviderCollectionObservation({ targetItemCount: configuredProviderCollectionTargetItemCount(target.config),
    status: "failed", acquisitionMode, failureKind: "unknown", targetWindowEndedAt });
  return { providerKey: target.providerKey, bindingFingerprint: fingerprint(target.sourceBindingId), acquisitionMode,
    status: "failed", executionState: "unknown", fetched: 0, inserted: 0, projected: 0, skippedDuplicates: 0,
    warningCount: 0, failureFingerprint: fingerprint("execution_outcome_unknown"),
    observability: observation };
};

export const executeCleanRealDayProviderAcquisition = async (params: {
  readonly targets: readonly CleanRealDaySourceBindingTarget[];
  readonly connection: PrismaIngestionWorkerConnection;
  readonly durableSnapshotReader: GitHubTrendingDurableSnapshotReader;
  readonly requestedUtcDay: string;
  readonly targetWindowEndedAt: Date;
  readonly runStartedAt: Date;
  readonly waitForXReadiness: boolean;
  readonly scheduledXRetryDeadline?: number;
  readonly scanExecution?: CollectionScanExecution;
  readonly xMissingOnly?: boolean;
  readonly sourceFetchDeadlineMs?: number;
}): Promise<CleanRealDayCollectionReport["scans"]> => {
  const closedRequestedUtcDay = requestedUtcDayIsClosed(
    params.runStartedAt,
    params.targetWindowEndedAt,
  );
  if (params.xMissingOnly && (!closedRequestedUtcDay ||
      params.requestedUtcDay >= params.runStartedAt.toISOString().slice(0, 10) ||
      params.targets.some(target => target.providerKey !== "x-twitter"))) {
    throw new Error("Missing-only X collection requires closed X-only targets");
  }
  const freshnessReferenceAt = providerCollectionFreshnessReferenceAt({
    observedAt: params.runStartedAt,
    targetWindowEndedAt: params.targetWindowEndedAt,
  });
  const liveTargets = params.targets.filter(
    (target) => !shouldReuseDurableSnapshot(target, closedRequestedUtcDay),
  );
  const liveRuntime =
    liveTargets.length === 0
      ? undefined
      : buildLiveRuntime({
          connection: params.connection,
          targets: params.targets,
          includeGitHub: !closedRequestedUtcDay,
          scanExecution: params.scanExecution,
          xMissingOnly: params.xMissingOnly,
          sourceFetchDeadlineMs: closedRequestedUtcDay ? undefined : (params.sourceFetchDeadlineMs ?? 300_000),
        });

  return runCleanRealDayProviderAcquisitionPlan({
    targets: params.targets,
    closedRequestedUtcDay,
    waitForXReadiness: params.waitForXReadiness,
    scheduledXRetryDeadline: params.scheduledXRetryDeadline,
    failureReferenceAt: freshnessReferenceAt,
    singleAttempt: params.xMissingOnly,
    collectLive: (target) => {
      if (liveRuntime === undefined) {
        throw new Error("Live provider acquisition runtime is unavailable");
      }
      return runCleanRealDayLiveTargetWithDatabaseAccess(target, () =>
        executeLiveTargetScan(
          target,
          liveRuntime.executeScan,
          freshnessReferenceAt,
          liveRuntime.scanExecution,
          liveRuntime.missingOnlyFetcher,
        ),
      );
    },
    collectDurableSnapshot: (target) =>
      acquireDurableGitHubSnapshot({
        target,
        reader: params.durableSnapshotReader,
        requestedUtcDay: params.requestedUtcDay,
        observedThrough: params.runStartedAt,
        targetWindowEndedAt: params.targetWindowEndedAt,
      }),
  });
};

export const requestedUtcDayIsClosed = (
  runStartedAt: Date,
  targetWindowEndedAt: Date,
): boolean =>
  Number.isFinite(runStartedAt.getTime()) &&
  Number.isFinite(targetWindowEndedAt.getTime()) &&
  runStartedAt.getTime() >= targetWindowEndedAt.getTime();

const acquireDurableGitHubSnapshot = async (params: {
  readonly target: CleanRealDaySourceBindingTarget;
  readonly reader: GitHubTrendingDurableSnapshotReader;
  readonly requestedUtcDay: string;
  readonly observedThrough: Date;
  readonly targetWindowEndedAt: Date;
}): Promise<ProviderScanResult> => {
  const bindingFingerprint = fingerprint(params.target.sourceBindingId);
  try {
    const durableSnapshotProof = await reuseGitHubTrendingDurableSnapshot({
      reader: params.reader,
      tenantId: params.target.tenantId,
      workspaceId: params.target.workspaceId,
      sourceBindingId: params.target.sourceBindingId,
      requestedUtcDay: params.requestedUtcDay,
      observedThrough: params.observedThrough,
    });
    return {
      providerKey: "github-trending-page",
      bindingFingerprint,
      acquisitionMode: "durable_snapshot_reuse",
      status: "succeeded",
      fetched: 0,
      inserted: 0,
      projected: 0,
      skippedDuplicates: 0,
      warningCount: 0,
      observability: durableSnapshotReuseProviderCollectionObservation({
        itemCount: durableSnapshotProof.rows.length,
        newestPublishedAt: new Date(durableSnapshotProof.group.publishedAt),
        targetWindowEndedAt: params.targetWindowEndedAt,
      }),
      durableSnapshotProof,
    };
  } catch (error) {
    return {
      providerKey: "github-trending-page",
      bindingFingerprint,
      acquisitionMode: "durable_snapshot_reuse",
      status: "failed",
      fetched: 0,
      inserted: 0,
      projected: 0,
      skippedDuplicates: 0,
      warningCount: 0,
      observability: unavailableProviderCollectionObservation({
        targetItemCount: 10,
        status: "failed",
        acquisitionMode: "durable_snapshot_reuse",
        targetWindowEndedAt: params.targetWindowEndedAt,
      }),
      failureFingerprint: fingerprint(message(error)),
    };
  }
};

export const buildLiveRuntime = (params: {
  readonly connection: PrismaIngestionWorkerConnection;
  readonly targets: readonly CleanRealDaySourceBindingTarget[];
  readonly includeGitHub: boolean;
  readonly scanExecution?: CollectionScanExecution;
  readonly xMissingOnly?: boolean;
  readonly sourceFetchDeadlineMs?: number;
}): {
  readonly executeScan: ExecuteScanUseCase;
  readonly scanExecution: CollectionScanExecution;
  readonly missingOnlyFetcher?: XMissingOnlyFetcher;
} => {
  const clock = new SystemClock();
  const ids = new CryptoIdGenerator();
  const baseScanExecution = composeCollectionScanExecution(
    params.connection, ids, clock, params.scanExecution,
  );
  const scanExecution = params.xMissingOnly ? {
    ...baseScanExecution,
    scanCursors: { findBySourceBinding: async () => null, save: async () => {} },
  } : baseScanExecution;
  const registryFetcher = new RegistrySourceFetcherAdapter(
    buildProviderRegistry(clock, params.includeGitHub),
    new CleanRealDaySourceConfigReader(params.targets, clock),
    new SocialResearchSourceQueryPlannerAdapter(),
  );
  const fetcher = new CircuitBreakerSourceFetcherAdapter(
    params.sourceFetchDeadlineMs === undefined ? registryFetcher :
      new CollectionFetchDeadline(registryFetcher, params.sourceFetchDeadlineMs),
    clock,
    { failureThreshold: 3, cooldownSeconds: 60 },
  );
  const missingOnlyFetcher = params.xMissingOnly ? new XMissingOnlyFetcher(
    fetcher, params.targets, (scope, candidates) => readExistingXIdentities(params.connection, scope, candidates),
  ) : undefined;
  const feedClient = cleanRealDayFeedProjectionClient(params.connection);
  const projectionClient = params.xMissingOnly ? {
    ...feedClient,
    $transaction: <T>(operation: (transaction: FeedProjectionClient) => Promise<T>, options: {
      readonly isolationLevel: "RepeatableRead" | "Serializable";
      readonly maxWait?: number;
      readonly timeout?: number;
    }) => {
      if (options.isolationLevel !== "Serializable") throw new Error("Missing-only X feed requires Serializable writes");
      return feedClient.$transaction(transaction => operation(xInsertOnlyFeedTransaction(transaction)), { isolationLevel: "Serializable" });
    },
  } : feedClient;
  const executeScan = new ExecuteScanUseCase(
    missingOnlyFetcher ?? fetcher,
    new PrismaSourceItemRepository(cleanRealDaySourceItemClient(params.connection), params.xMissingOnly ? "insert-missing" : "update-existing"),
    new PrismaFeedProjectionAdapter(
      projectionClient,
      ids,
    ),
    new PrismaScanAttemptRepository(params.connection),
    scanExecution.scanCursors,
    scanExecution.reporter,
    new PrismaScanFailureQueueAdapter(
      params.connection,
      new InMemoryMetricsRecorder(),
      ids,
    ),
    new PrismaScanLeaseAdapter(params.connection, ids),
    ids,
    clock,
    undefined,
    params.xMissingOnly ? noopSourceItemEnrichment : new ArticleContentSourceItemEnrichmentAdapter(new HttpReadabilityArticleContentExtractor()),
    new ConversationUnitProjectionAdapter(
      new PrismaConversationUnitRepository(params.connection, ids),
      ids,
    ),
    params.xMissingOnly ? NOOP_SOURCE_CANDIDATE_MEMORY : new PrismaSourceCandidateMemoryRepository(params.connection, ids),
    new PrismaSourceEngagementProjectionAdapter(params.connection, ids),
  );
  return { executeScan, scanExecution, ...(missingOnlyFetcher === undefined ? {} : { missingOnlyFetcher }) };
};

export const runCleanRealDayLiveTargetWithDatabaseAccess = <Result>(
  target: Pick<CleanRealDaySourceBindingTarget, "tenantId" | "workspaceId">,
  operation: () => Result,
): Result => runWithTenantDatabaseAccess(target, operation);

export const cleanRealDayFeedProjectionClient = (
  connection: CleanRealDayFeedProjectionConnection,
): TransactionalFeedProjectionClient => ({
  feedItem: connection.feedItem,
  feedSignalBaselineSample: connection.feedSignalBaselineSample,
  $transaction: (operation, options) =>
    connection.$transaction(async (rawTransaction) => {
      const transaction = rawTransaction as unknown as FeedProjectionClient;
      await setCollectionLockDeadline(transaction);
      return operation(transaction);
    }, {
      ...options,
      maxWait: 30_000,
      timeout: 300_000,
    }),
});

/** Bound row-lock waits without changing the shared runtime pool budget. */
export const cleanRealDaySourceItemClient = (connection: PrismaIngestionWorkerConnection): PrismaIngestionWorkerConnection =>
  new Proxy(connection, {
    get(target, property) {
      if (property !== "$transaction") return Reflect.get(target, property, target);
      return <T>(operation: (transaction: unknown) => Promise<T>, options: Parameters<PrismaIngestionWorkerConnection["$transaction"]>[1]) =>
        target.$transaction(async (transaction) => {
          await setCollectionLockDeadline(transaction as unknown as FeedProjectionClient);
          return operation(transaction);
        }, options);
    },
  });

const setCollectionLockDeadline = async (transaction: Pick<FeedProjectionClient, "$executeRawUnsafe">): Promise<void> => {
  if (transaction.$executeRawUnsafe === undefined) throw new Error("Collection lock deadline unavailable");
  await transaction.$executeRawUnsafe("SET LOCAL lock_timeout = '2000ms'");
};

const executeLiveTargetScan = async (
  target: CleanRealDaySourceBindingTarget,
  executeScan: ExecuteScanUseCase,
  targetWindowEndedAt: Date,
  scanExecution: CollectionScanExecution,
  missingOnlyFetcher?: XMissingOnlyFetcher,
): Promise<ProviderScanResult> => {
  const bindingFingerprint = fingerprint(target.sourceBindingId);
  if (target.providerKey === "x-twitter" && !xCollectorConfigured()) {
    return {
      providerKey: target.providerKey,
      bindingFingerprint,
      acquisitionMode: "live_collection",
      status: "skipped",
      fetched: 0,
      inserted: 0,
      projected: 0,
      skippedDuplicates: 0,
      warningCount: 0,
      observability: unavailableProviderCollectionObservation({
        targetItemCount: configuredProviderCollectionTargetItemCount(
          target.config,
        ),
        status: "skipped",
        targetWindowEndedAt,
      }),
      failureFingerprint: fingerprint("x_collector_not_configured"),
    };
  }
  const scanJobId = scanExecution.scanJobIdForAttempt({
    tenantId: tenantId(target.tenantId),
    workspaceId: workspaceId(target.workspaceId),
    sourceBindingId: target.sourceBindingId,
    scanPolicyId: target.scanPolicyId,
  });
  const result = await executeScan.execute({
    tenantId: tenantId(target.tenantId),
    workspaceId: workspaceId(target.workspaceId),
    scanJobId,
    interestId: target.interestId,
    sourceBindingId: target.sourceBindingId,
    scanPolicyId: target.scanPolicyId,
    providerKey: target.providerKey,
    sourceQuery: cleanDaySourceQuery(target.providerKey, target.sourceQuery),
    interestQuerySnapshot: target.interestQuery,
    correlationId: scanExecution.correlationId,
    causationId: scanExecution.causationId,
    retryBudget: 0,
    leaseTtlSeconds: 600,
  });
  const existingCount = missingOnlyFetcher?.skippedByScan.get(scanJobId) ?? 0;
  missingOnlyFetcher?.skippedByScan.delete(scanJobId);
  if (!result.ok) {
    // Only a recorded failure establishes that outcome handling completed.
    // In particular, lease-release or reporting failures may follow writes.
    if (!(result.error instanceof DomainError) || result.error.details.reason !== "scan_failure_recorded") {
      return unknownExecution(target, "live_collection", targetWindowEndedAt);
    }
    const failureKind = collectionProviderFailureKind(result.error, target.providerKey);
    const rateLimited = failureKind === "rate_limited";
    const deferredXRetryAt = target.providerKey === "x-twitter"
      ? xRateLimitRetryAt(result.error, Date.now())
      : undefined;
    return {
      providerKey: target.providerKey,
      bindingFingerprint,
      acquisitionMode: "live_collection",
      status: "failed",
      fetched: 0,
      inserted: 0,
      projected: 0,
      skippedDuplicates: 0,
      warningCount: 0,
      ...(collectionProviderFailureRetryable(result.error, target.providerKey) === false ? { nonRetryable: true as const } : {}),
      ...(deferredXRetryAt === undefined ? {} : { deferredXRetryAt }),
      observability: unavailableProviderCollectionObservation({
        targetItemCount: configuredProviderCollectionTargetItemCount(
          target.config,
        ),
        status: "failed",
        rateLimited,
        failureKind,
        targetWindowEndedAt,
      }),
      failureFingerprint: fingerprint(message(result.error)),
    };
  }
  return {
    providerKey: target.providerKey,
    bindingFingerprint,
    acquisitionMode: "live_collection",
    status: "succeeded",
    fetched: result.value.fetched + existingCount,
    inserted: result.value.inserted,
    projected: result.value.projected,
    skippedDuplicates: result.value.skippedDuplicates + existingCount,
    warningCount: result.value.warnings.length,
    observability: successfulProviderCollectionObservation({
      telemetry: result.value.telemetry,
      replayedWithoutTelemetry: result.value.replayedWithoutTelemetry,
      fetched: result.value.fetched + existingCount,
      inserted: result.value.inserted,
      storageDuplicates: result.value.skippedDuplicates + existingCount,
      targetWindowEndedAt,
    }),
  };
};

const shouldReuseDurableSnapshot = (
  target: CleanRealDaySourceBindingTarget,
  closedRequestedUtcDay: boolean,
): boolean =>
  closedRequestedUtcDay && target.providerKey === "github-trending-page";
