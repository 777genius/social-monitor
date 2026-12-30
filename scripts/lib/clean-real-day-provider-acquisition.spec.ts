import {
  currentDatabaseAccess,
  type DatabaseAccess,
} from "@social-monitor/platform-persistence";

import type { CleanRealDayCollectionReport } from "./clean-real-day-collection-report";
import {
  buildLiveRuntime,
  cleanRealDayFeedProjectionClient,
  cleanRealDaySourceItemClient,
  executeCleanRealDayProviderAcquisition,
  requestedUtcDayIsClosed,
  runCleanRealDayProviderAcquisitionPlan,
  runCleanRealDayLiveTargetWithDatabaseAccess,
  type CleanRealDaySourceBindingTarget,
} from "./clean-real-day-provider-acquisition";
import {
  durableSnapshotReuseProviderCollectionObservation,
  successfulProviderCollectionObservation,
  unavailableProviderCollectionObservation,
} from "./provider-collection-observability";
import {
  discoverSingleScopeCleanRealDayTargets,
} from "../run-reader-summary-clean-real-day-collection";

describe("clean real-day provider acquisition", () => {
  it("starts a healthy provider when four X bindings are stalled", async () => {
    let release!: () => void, healthyCompleted!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const healthy = new Promise<void>((resolve) => { healthyCompleted = resolve; });
    const xTargets = Array.from({ length: 4 }, (_, i) => ({ ...target("x-twitter"), sourceBindingId: `x-${i}` }));
    const hn = target("hacker-news");
    const started: string[] = [];
    const pending = runCleanRealDayProviderAcquisitionPlan({ targets: [...xTargets, hn], closedRequestedUtcDay: false,
      collectLive: async (item) => {
        started.push(item.sourceBindingId);
        if (item.providerKey === "x-twitter") await held;
        else healthyCompleted();
        return liveScan(item, 10);
      }, collectDurableSnapshot: jest.fn(), waitForXReadiness: false });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([healthy, new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error("Healthy provider starved")), 2000);
      })]);
      expect(started.filter((id) => id.startsWith("x-"))).toHaveLength(3);
      expect(started).toContain(hn.sourceBindingId);
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
      release();
      await pending;
    }
    expect(started).toContain("x-3");
  });

  it.each([false, true])("honors non-retryable unknown failures with readiness=%s", async (waitForXReadiness) => {
    jest.useFakeTimers();
    try {
      const x = target("x-twitter"), healthy = target("hacker-news");
      const collectLive = jest.fn(async (item: typeof x) => item === x
        ? { ...liveScan(item, 0), status: "failed" as const, nonRetryable: true as const,
            observability: unavailableProviderCollectionObservation({ targetItemCount: 10,
              status: "failed", failureKind: "unknown", targetWindowEndedAt: new Date() }) }
        : liveScan(item, 10));
      const pending = runCleanRealDayProviderAcquisitionPlan({ targets: [x, healthy], closedRequestedUtcDay: false,
        collectLive, collectDurableSnapshot: jest.fn(), waitForXReadiness, scheduledXRetryDeadline: Number.MAX_SAFE_INTEGER });
      await jest.runAllTimersAsync();
      const scans = await pending;
      expect(collectLive.mock.calls.filter(([item]) => item === x)).toHaveLength(1);
      expect(scans[0]).toMatchObject({ status: "failed", attemptCount: 1, observability: { failureKind: "unknown" } });
      expect(scans[0]).not.toHaveProperty("nonRetryable");
      expect(scans[1]).toMatchObject({ status: "succeeded" });
    } finally { jest.useRealTimers(); }
  });

  it("does not schedule an earlier X cooldown after a later non-retryable failure", async () => {
    const x = target("x-twitter");
    const collectLive = jest.fn()
      .mockResolvedValueOnce({ ...liveScan(x, 1), status: "failed", deferredXRetryAt: Date.now() - 6_000 })
      .mockResolvedValueOnce({ ...liveScan(x, 0), status: "failed", nonRetryable: true,
        observability: unavailableProviderCollectionObservation({ targetItemCount: 10, status: "failed",
          failureKind: "unknown", targetWindowEndedAt: new Date() }) });
    const scans = await runCleanRealDayProviderAcquisitionPlan({ targets: [x], closedRequestedUtcDay: false,
      collectLive, collectDurableSnapshot: jest.fn(), waitForXReadiness: false, scheduledXRetryDeadline: Date.now() + 60_000 });
    expect(collectLive).toHaveBeenCalledTimes(2);
    expect(scans[0]).toMatchObject({ status: "failed", attemptCount: 2 });
    expect(scans[0]).not.toHaveProperty("nonRetryable");
    expect(scans[0]).not.toHaveProperty("deferredXRetryAt");
  });

  it.each(["auth_failed", "invalid_query"] as const)(
    "does not immediately retry terminal provider failure %s",
    async (failureKind) => {
      const failed = target("x-twitter"), healthy = target("hacker-news");
      const collectLive = jest.fn(async (item: typeof failed) => item === failed
        ? { ...liveScan(item, 0), status: "failed" as const,
            observability: unavailableProviderCollectionObservation({ targetItemCount: 10,
              status: "failed", failureKind, targetWindowEndedAt: new Date() }) }
        : liveScan(item, 10));
      const scans = await runCleanRealDayProviderAcquisitionPlan({ targets: [failed, healthy],
        closedRequestedUtcDay: false, collectLive, collectDurableSnapshot: jest.fn(), waitForXReadiness: false });
      expect(collectLive.mock.calls.filter(([item]) => item === failed)).toHaveLength(1);
      expect(collectLive.mock.calls.some(([item]) => item === healthy)).toBe(true);
      expect(scans[0]).toMatchObject({ status: "failed", attemptCount: 1, observability: { failureKind } });
      expect(scans[1]).toMatchObject({ status: "succeeded" });
    },
  );

  it("retries only a scheduled X rate limit with a reset inside the deadline", async () => {
    const x = target("x-twitter");
    const rateLimited = {
      ...liveScan(x, 0),
      status: "failed" as const,
      deferredXRetryAt: Date.now() - 6_000,
      observability: unavailableProviderCollectionObservation({
        targetItemCount: 10, status: "failed", rateLimited: true,
        failureKind: "rate_limited", targetWindowEndedAt: new Date(),
      }),
    };
    const collectLive = jest.fn().mockResolvedValueOnce(rateLimited).mockResolvedValueOnce(liveScan(x, 10));
    const scans = await runCleanRealDayProviderAcquisitionPlan({
      targets: [x], closedRequestedUtcDay: false, collectLive,
      collectDurableSnapshot: jest.fn(), waitForXReadiness: false,
      scheduledXRetryDeadline: Date.now() + 60_000,
    });
    expect(collectLive).toHaveBeenCalledTimes(2);
    expect(scans[0]).toMatchObject({ providerKey: "x-twitter", status: "succeeded", attemptCount: 2 });
    expect(scans[0]).not.toHaveProperty("deferredXRetryAt");
  });

  it("leaves X partial when its reset exceeds the scheduled deadline", async () => {
    const x = target("x-twitter");
    const collectLive = jest.fn(async () => ({ ...liveScan(x, 0), status: "failed" as const,
      deferredXRetryAt: Date.now() + 120_000,
      observability: unavailableProviderCollectionObservation({ targetItemCount: 10,
        status: "failed", rateLimited: true, failureKind: "rate_limited", targetWindowEndedAt: new Date() }),
    }));
    const scans = await runCleanRealDayProviderAcquisitionPlan({ targets: [x],
      closedRequestedUtcDay: false, collectLive, collectDurableSnapshot: jest.fn(),
      waitForXReadiness: false, scheduledXRetryDeadline: Date.now() + 60_000 });
    expect(collectLive).toHaveBeenCalledTimes(1);
    expect(scans[0]).toMatchObject({ status: "failed", attemptCount: 1 });
  });

  it.each([
    { closedRequestedUtcDay: false, scheduledXRetryDeadline: undefined },
    { closedRequestedUtcDay: true, scheduledXRetryDeadline: Date.now() + 60_000 },
  ])("does not retry without a deadline or for closed dates: %o", async (options) => {
    const x = target("x-twitter");
    const collectLive = jest.fn(async () => ({ ...liveScan(x, 0), status: "failed" as const,
      deferredXRetryAt: Date.now() - 6_000,
      observability: unavailableProviderCollectionObservation({ targetItemCount: 10,
        status: "failed", rateLimited: true, failureKind: "rate_limited", targetWindowEndedAt: new Date() }),
    }));
    const scans = await runCleanRealDayProviderAcquisitionPlan({ targets: [x], ...options,
      collectLive, collectDurableSnapshot: jest.fn(), waitForXReadiness: false });
    expect(collectLive).toHaveBeenCalledTimes(1);
    expect(scans[0]).toMatchObject({ status: "failed", attemptCount: 1 });
  });

  it("does not exceed the three-attempt budget when the third X attempt is rate-limited", async () => {
    const x = target("x-twitter");
    let attempt = 0;
    const collectLive = jest.fn(async () => {
      attempt += 1;
      const rateLimited = attempt === 3;
      return {
        ...liveScan(x, 0),
        status: "failed" as const,
        ...(rateLimited ? { deferredXRetryAt: Date.now() - 6_000 } : {}),
        observability: unavailableProviderCollectionObservation({
          targetItemCount: 10,
          status: "failed",
          rateLimited,
          failureKind: rateLimited ? "rate_limited" : "unavailable",
          targetWindowEndedAt: new Date(),
        }),
      };
    });
    const scans = await runCleanRealDayProviderAcquisitionPlan({
      targets: [x],
      closedRequestedUtcDay: false,
      collectLive,
      collectDurableSnapshot: jest.fn(),
      waitForXReadiness: false,
      scheduledXRetryDeadline: Date.now() + 60_000,
    });
    expect(collectLive).toHaveBeenCalledTimes(3);
    expect(scans[0]).toMatchObject({ status: "failed", attemptCount: 3 });
  });

  it("does not add a scheduled retry when the readiness retry budget is active", async () => {
    jest.useFakeTimers();
    try {
      const x = target("x-twitter");
      const collectLive = jest.fn(async () => ({
        ...liveScan(x, 0),
        status: "failed" as const,
        deferredXRetryAt: Date.now() - 6_000,
        observability: unavailableProviderCollectionObservation({
          targetItemCount: 10,
          status: "failed",
          rateLimited: true,
          failureKind: "rate_limited",
          targetWindowEndedAt: new Date(),
        }),
      }));
      const pending = runCleanRealDayProviderAcquisitionPlan({
        targets: [x],
        closedRequestedUtcDay: false,
        collectLive,
        collectDurableSnapshot: jest.fn(),
        waitForXReadiness: true,
        scheduledXRetryDeadline: Number.MAX_SAFE_INTEGER,
      });
      await jest.runAllTimersAsync();
      const scans = await pending;
      expect(collectLive).toHaveBeenCalledTimes(3);
      expect(scans[0]).toMatchObject({ status: "failed", attemptCount: 3 });
    } finally {
      jest.useRealTimers();
    }
  });


  it.each(["auth_failed", "invalid_query"] as const)(
    "stops readiness retries on the latest %s failure even when retaining useful coverage",
    async (failureKind) => {
      jest.useFakeTimers();
      try {
        const x = target("x-twitter");
        const collectLive = jest.fn()
          .mockResolvedValueOnce(liveScan(x, 17))
          .mockResolvedValueOnce({
            ...liveScan(x, 0),
            status: "failed" as const,
            observability: unavailableProviderCollectionObservation({
              targetItemCount: 10,
              status: "failed",
              failureKind,
              targetWindowEndedAt: new Date(),
            }),
          })
          .mockResolvedValue(liveScan(x, 29));
        const pending = runCleanRealDayProviderAcquisitionPlan({
          targets: [x],
          closedRequestedUtcDay: false,
          collectLive,
          collectDurableSnapshot: jest.fn(),
          waitForXReadiness: true,
        });
        await jest.runAllTimersAsync();
        const scans = await pending;
        expect(collectLive).toHaveBeenCalledTimes(2);
        expect(scans[0]).toMatchObject({
          status: "succeeded",
          attemptCount: 2,
          observability: { slo: { evaluatedItemCount: 17 } },
        });
      } finally {
        jest.useRealTimers();
      }
    },
  );

  it.each(["unknown", "unavailable"] as const)(
    "reports the later rate limit after an initial %s failure without coverage",
    async (firstKind) => {
      const x = target("x-twitter");
      const failed = (kind: typeof firstKind | "rate_limited"): PlannedScan => ({
        ...liveScan(x, 0),
        status: "failed",
        observability: unavailableProviderCollectionObservation({
          targetItemCount: 10,
          status: "failed",
          rateLimited: kind === "rate_limited",
          failureKind: kind,
          targetWindowEndedAt: new Date(),
        }),
      });
      const collectLive = jest.fn()
        .mockResolvedValueOnce(failed(firstKind))
        .mockResolvedValue(failed("rate_limited"));
      const scans = await runCleanRealDayProviderAcquisitionPlan({
        targets: [x],
        closedRequestedUtcDay: false,
        collectLive,
        collectDurableSnapshot: jest.fn(),
        waitForXReadiness: false,
      });

      expect(collectLive).toHaveBeenCalledTimes(2);
      expect(scans[0]).toMatchObject({
        status: "failed",
        attemptCount: 2,
        observability: {
          failureKind: "rate_limited",
          rateLimitEventCount: 1,
          slo: { retryDisposition: "deferred", evaluatedItemCount: 0 },
        },
      });
    },
  );

  it("does not use or advance the live cursor for a missing-only historical X run", async () => {
    const liveCursors = { findBySourceBinding: jest.fn(), save: jest.fn() };
    const runtime = buildLiveRuntime({
      connection: {} as never, targets: [target("x-twitter")], includeGitHub: false, xMissingOnly: true,
      scanExecution: {
        scanCursors: liveCursors,
        reporter: { reportSucceeded: jest.fn(), reportFailed: jest.fn() },
        scanJobIdForAttempt: () => "scan", correlationId: "correlation", causationId: "cause",
      },
    });
    await expect(runtime.scanExecution.scanCursors.findBySourceBinding({} as never)).resolves.toBeNull();
    await runtime.scanExecution.scanCursors.save({} as never);
    expect(liveCursors.findBySourceBinding).not.toHaveBeenCalled();
    expect(liveCursors.save).not.toHaveBeenCalled();
    expect(runtime.missingOnlyFetcher).toBeDefined();
  });

  it("refuses missing-only mode for other providers or a not-yet-closed day", async () => {
    const base = { connection: {} as never, durableSnapshotReader: {} as never,
      requestedUtcDay: "2026-11-25", targetWindowEndedAt: new Date("2026-11-25T09:00:00Z"),
      runStartedAt: new Date("2026-11-28T00:00:00Z"), waitForXReadiness: false, xMissingOnly: true };
    await expect(executeCleanRealDayProviderAcquisition({ ...base, targets: [target("reddit")] }))
      .rejects.toThrow("closed X-only targets");
    await expect(executeCleanRealDayProviderAcquisition({ ...base, requestedUtcDay: "2026-11-28",
      targets: [target("x-twitter")] })).rejects.toThrow("closed X-only targets");
  });
  it("switches GitHub to reuse exactly when the requested UTC day closes", () => {
    const endedAt = new Date("2026-07-24T00:00:00.000Z");

    expect(
      requestedUtcDayIsClosed(
        new Date("2026-07-23T23:59:59.999Z"),
        endedAt,
      ),
    ).toBe(false);
    expect(requestedUtcDayIsClosed(new Date(endedAt), endedAt)).toBe(true);
  });

  it("uses one network-free durable read for closed-day GitHub with no retry", async () => {
    const targets = [target("github-trending-page"), target("hacker-news")];
    const collectLive = jest.fn(async (item: Target) => liveScan(item, 10));
    const collectDurableSnapshot = jest.fn(async () => durableScan());

    const scans = await runCleanRealDayProviderAcquisitionPlan({
      targets,
      closedRequestedUtcDay: true,
      collectLive,
      collectDurableSnapshot,
      waitForXReadiness: false,
    });

    expect(collectDurableSnapshot).toHaveBeenCalledTimes(1);
    expect(collectLive).toHaveBeenCalledTimes(1);
    expect(collectLive.mock.calls[0]?.[0].providerKey).toBe("hacker-news");
    expect(scans.find(isGitHubScan)).toMatchObject({
      acquisitionMode: "durable_snapshot_reuse",
      attemptCount: 1,
      fetched: 0,
      inserted: 0,
      projected: 0,
    });
  });

  it("does not retry an invalid closed-day durable snapshot", async () => {
    const collectLive = jest.fn(async (item: Target) => liveScan(item, 10));
    const collectDurableSnapshot = jest.fn(async () => failedDurableScan());

    const scans = await runCleanRealDayProviderAcquisitionPlan({
      targets: [target("github-trending-page")],
      closedRequestedUtcDay: true,
      collectLive,
      collectDurableSnapshot,
      waitForXReadiness: false,
    });

    expect(collectLive).not.toHaveBeenCalled();
    expect(collectDurableSnapshot).toHaveBeenCalledTimes(1);
    expect(scans[0]).toMatchObject({
      status: "failed",
      acquisitionMode: "durable_snapshot_reuse",
      attemptCount: 1,
    });
  });

  it("keeps current-day GitHub on the explicit live path", async () => {
    const collectLive = jest.fn(async (item: Target) => liveScan(item, 10));
    const collectDurableSnapshot = jest.fn(async () => durableScan());

    const scans = await runCleanRealDayProviderAcquisitionPlan({
      targets: [target("github-trending-page")],
      closedRequestedUtcDay: false,
      collectLive,
      collectDurableSnapshot,
      waitForXReadiness: false,
    });

    expect(collectLive).toHaveBeenCalledTimes(1);
    expect(collectDurableSnapshot).not.toHaveBeenCalled();
    expect(scans[0]).toMatchObject({
      acquisitionMode: "live_collection",
      attemptCount: 1,
    });
  });

  it("leaves non-GitHub live retry behavior unchanged", async () => {
    let attempt = 0;
    const collectLive = jest.fn(async (item: Target) => {
      attempt += 1;
      return liveScan(item, attempt === 3 ? 10 : 1);
    });

    const scans = await runCleanRealDayProviderAcquisitionPlan({
      targets: [target("hacker-news")],
      closedRequestedUtcDay: true,
      collectLive,
      collectDurableSnapshot: jest.fn(async () => durableScan()),
      waitForXReadiness: false,
    });

    expect(collectLive).toHaveBeenCalledTimes(3);
    expect(scans[0]).toMatchObject({
      providerKey: "hacker-news",
      acquisitionMode: "live_collection",
      attemptCount: 3,
    });
  });

  it("does not retry a failed historical X segment even when readiness retries are enabled", async () => {
    const collectLive = jest.fn(async (item: Target): Promise<PlannedScan> => ({
      ...liveScan(item, 0),
      status: "failed",
      observability: unavailableProviderCollectionObservation({
        targetItemCount: 10,
        status: "failed",
        acquisitionMode: "live_collection",
        targetWindowEndedAt: new Date("2026-07-24T00:00:00.000Z"),
      }),
      failureFingerprint: "failure",
    }));

    const scans = await runCleanRealDayProviderAcquisitionPlan({
      targets: [target("x-twitter")],
      closedRequestedUtcDay: true,
      collectLive,
      collectDurableSnapshot: jest.fn(async () => durableScan()),
      waitForXReadiness: true,
      singleAttempt: true,
    });

    expect(collectLive).toHaveBeenCalledTimes(1);
    expect(scans[0]).toMatchObject({ status: "failed", attemptCount: 1 });
  });

  it("runs live acquisition inside its DB-derived tenant workspace access", async () => {
    const scope = {
      tenantId: "93d91443-5598-4f2e-baa5-a85cbe30b9c4",
      workspaceId: "2b61fe09-5f67-4e34-874d-7e92210d73aa",
    };
    let observedAccess: ReturnType<typeof currentDatabaseAccess>;

    await runCleanRealDayLiveTargetWithDatabaseAccess(scope, async () => {
      observedAccess = currentDatabaseAccess();
    });

    expect(observedAccess).toEqual({ kind: "tenant", ...scope });
    expect(currentDatabaseAccess()).toBeUndefined();
  });

  it("discovers targets with explicit system database access", async () => {
    let observedAccess: DatabaseAccess | undefined;
    const targets = [target("hacker-news")];

    await expect(
      discoverSingleScopeCleanRealDayTargets(async () => {
        observedAccess = currentDatabaseAccess();
        return targets;
      }),
    ).resolves.toBe(targets);

    expect(observedAccess).toEqual({
      kind: "system",
      reason: "clean real-day enabled provider target discovery",
    });
    expect(currentDatabaseAccess()).toBeUndefined();
  });

  it("ignores legacy scopes when the deterministic production scope exists", async () => {
    const productionScope = {
      tenantId: "00000000-0000-7000-8000-000000006101",
      workspaceId: "00000000-0000-7000-8000-000000006102",
    };
    const productionTargets = [
      { ...target("reddit"), ...productionScope },
      { ...target("rss"), ...productionScope },
    ];
    const targets = [target("hacker-news"), ...productionTargets];

    await expect(
      discoverSingleScopeCleanRealDayTargets(async () => targets),
    ).resolves.toEqual(productionTargets);
  });

  it("fails closed before acquisition when discovery returns no scopes", async () => {
    const acquireLive = jest.fn();

    await expect(
      discoverSingleScopeCleanRealDayTargets(async () => []).then(acquireLive),
    ).rejects.toThrow(
      "expected exactly one tenant/workspace scope, found 0",
    );
    expect(acquireLive).not.toHaveBeenCalled();
  });

  it("fails closed before acquisition for multiple non-production scopes", async () => {
    const targets = [
      target("hacker-news"),
      {
        ...target("reddit"),
        workspaceId: "workspace-b",
      },
    ];
    const acquireLive = jest.fn();

    await expect(
      discoverSingleScopeCleanRealDayTargets(async () => targets).then(
        acquireLive,
      ),
    ).rejects.toThrow(
      "expected exactly one tenant/workspace scope, found 2",
    );
    expect(acquireLive).not.toHaveBeenCalled();
  });

  it("preserves targets when discovery returns one scope", async () => {
    const targets = [target("hacker-news"), target("reddit")];

    await expect(
      discoverSingleScopeCleanRealDayTargets(async () => targets),
    ).resolves.toBe(targets);
  });

  it("bounds source transaction locks without changing other client delegates", async () => {
    const execute = jest.fn().mockResolvedValue(0);
    const operation = jest.fn().mockResolvedValue("done");
    const sourceItem = {};
    const transaction = jest.fn(async (work: (value: unknown) => Promise<string>) => work({ $executeRawUnsafe: execute }));
    const client = cleanRealDaySourceItemClient({ sourceItem, $transaction: transaction } as never);
    expect(client.sourceItem).toBe(sourceItem);
    await expect(client.$transaction(operation, { isolationLevel: "Serializable" })).resolves.toBe("done");
    expect(execute).toHaveBeenCalledWith("SET LOCAL lock_timeout = '2000ms'");
    expect(execute.mock.invocationCallOrder[0]).toBeLessThan(operation.mock.invocationCallOrder[0]!);
  });

  it("fails closed when a source transaction cannot set its lock deadline", async () => {
    const operation = jest.fn().mockResolvedValue("done");
    const transaction = jest.fn(async (work: (value: unknown) => Promise<string>) => work({}));
    const client = cleanRealDaySourceItemClient({ $transaction: transaction } as never);
    await expect(client.$transaction(operation, { isolationLevel: "Serializable" }))
      .rejects.toThrow("Collection lock deadline unavailable");
    expect(operation).not.toHaveBeenCalled();
  });

  it("sets a transaction-local feed lock deadline before projection", async () => {
    const execute = jest.fn().mockResolvedValue(0);
    const operation = jest.fn().mockResolvedValue("done");
    const transaction = jest.fn(async (work: (value: unknown) => Promise<string>) => work({ $executeRawUnsafe: execute }));
    const client = cleanRealDayFeedProjectionClient({ feedItem: {} as never,
      feedSignalBaselineSample: {} as never, $transaction: transaction as never });
    await expect(client.$transaction(operation, { isolationLevel: "Serializable" })).resolves.toBe("done");
    expect(execute).toHaveBeenCalledWith("SET LOCAL lock_timeout = '2000ms'");
    expect(execute.mock.invocationCallOrder[0]).toBeLessThan(operation.mock.invocationCallOrder[0]!);
  });

  it("fails closed if the feed transaction cannot set its lock deadline", async () => {
    const operation = jest.fn().mockResolvedValue("done");
    const transaction = jest.fn(async (work: (value: unknown) => Promise<string>) => work({}));
    const client = cleanRealDayFeedProjectionClient({ feedItem: {} as never,
      feedSignalBaselineSample: {} as never, $transaction: transaction as never });
    await expect(client.$transaction(operation, { isolationLevel: "Serializable" }))
      .rejects.toThrow("Collection lock deadline unavailable");
    expect(operation).not.toHaveBeenCalled();
  });

  it("extends the feed projection transaction budget for 100-item writes", async () => {
    const transaction = jest.fn().mockResolvedValue("complete");
    const client = cleanRealDayFeedProjectionClient({
      feedItem: {} as never,
      feedSignalBaselineSample: {} as never,
      $transaction: transaction as never,
    });

    await client.$transaction(async () => "complete", {
      isolationLevel: "Serializable",
    });

    expect(transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: "Serializable",
      maxWait: 30_000,
      timeout: 300_000,
    });
  });
});

type Target = CleanRealDaySourceBindingTarget;
type PlannedScan = Omit<
  CleanRealDayCollectionReport["scans"][number],
  "attemptCount"
>;

const isGitHubScan = (
  scan: CleanRealDayCollectionReport["scans"][number],
): boolean => scan.providerKey === "github-trending-page";

const target = (
  providerKey: Target["providerKey"],
): CleanRealDaySourceBindingTarget => ({
  tenantId: "tenant-a",
  workspaceId: "workspace-a",
  interestId: `interest-${providerKey}`,
  interestQuery: providerKey,
  sourceBindingId: `binding-${providerKey}`,
  scanPolicyId: `policy-${providerKey}`,
  providerKey,
  config: { maxItems: 10 },
  sourceQuery: {
    mode: providerKey === "github-trending-page" ? "listing" : "search",
    query: providerKey,
  },
});

const liveScan = (target: Target, accepted: number): PlannedScan => ({
  providerKey: target.providerKey,
  bindingFingerprint: "binding",
  acquisitionMode: "live_collection",
  status: "succeeded",
  fetched: accepted,
  inserted: accepted,
  projected: accepted,
  skippedDuplicates: 0,
  warningCount: 0,
  observability: successfulProviderCollectionObservation({
    telemetry: {
      targetItemCount: 10,
      collectedItemCount: accepted,
      acceptedItemCount: accepted,
      outsideWindowItemCount: 0,
      pageCount: 1,
      paginationDuplicateItemCount: 0,
      paginationStopReason: "target_items",
      rateLimitEventCount: 0,
      oldestAcceptedPublishedAt: new Date("2026-07-23T23:58:00.000Z"),
      newestAcceptedPublishedAt: new Date("2026-07-23T23:59:00.000Z"),
    },
    fetched: accepted,
    inserted: accepted,
    storageDuplicates: 0,
    targetWindowEndedAt: new Date("2026-07-24T00:00:00.000Z"),
  }),
});

const durableScan = (): PlannedScan => ({
  providerKey: "github-trending-page",
  bindingFingerprint: "binding",
  acquisitionMode: "durable_snapshot_reuse",
  status: "succeeded",
  fetched: 0,
  inserted: 0,
  projected: 0,
  skippedDuplicates: 0,
  warningCount: 0,
  observability: durableSnapshotReuseProviderCollectionObservation({
    itemCount: 10,
    newestPublishedAt: new Date("2026-07-23T23:59:00.000Z"),
    targetWindowEndedAt: new Date("2026-07-24T00:00:00.000Z"),
  }),
});

const failedDurableScan = (): PlannedScan => ({
  providerKey: "github-trending-page",
  bindingFingerprint: "binding",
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
    targetWindowEndedAt: new Date("2026-07-24T00:00:00.000Z"),
  }),
  failureFingerprint: "failure",
});
