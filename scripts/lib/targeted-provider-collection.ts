import type { ProviderCollectionRetryDisposition } from "@social-monitor/ingestion/features/provider-collection-slo/provider-collection-slo-policy";

export type TargetedProviderCollectionOutcome<TTarget, TResult> = {
  readonly target: TTarget;
  readonly attempts: readonly TResult[];
  readonly result: TResult;
  readonly retryStopReason?: "duplicate_plan";
};

export type ProviderCollectionReadinessRetryPolicy<TTarget, TResult> = {
  readonly delaysMs: readonly number[];
  readonly maxTotalAttempts: number;
  readonly shouldRetry: (target: TTarget, result: TResult) => boolean;
  readonly wait?: (delayMs: number) => Promise<void>;
  readonly onWait?: (params: {
    readonly target: TTarget;
    readonly delayMs: number;
    readonly attemptNumber: number;
  }) => void;
};

export const runTargetedProviderCollection = async <TTarget, TResult>(params: {
  readonly targets: readonly TTarget[];
  readonly retryBudget: number;
  readonly collect: (
    target: TTarget,
    attemptNumber: number,
  ) => Promise<TResult>;
  readonly initialConcurrency?: number;
  readonly initialLaneKeys?: (target: TTarget) => readonly string[];
  readonly initialGroupKey?: (target: TTarget) => string;
  readonly initialGroupLimit?: number;
  readonly retryDisposition: (
    result: TResult,
  ) => ProviderCollectionRetryDisposition;
  readonly selectPreferredResult?: (
    current: TResult,
    candidate: TResult,
  ) => TResult;
  readonly retryPlanKey?: (params: {
    readonly target: TTarget;
    readonly attemptNumber: number;
  }) => string | undefined;
  readonly stopDuplicatePlanRetry?: (latestAttempt: TResult) => boolean;
  readonly readinessRetry?: ProviderCollectionReadinessRetryPolicy<
    TTarget,
    TResult
  >;
}): Promise<readonly TargetedProviderCollectionOutcome<TTarget, TResult>[]> => {
  if ((params.initialConcurrency ?? 1) > 1) {
    const lanes = await initialRound(
      params.targets,
      async (target) => {
        const outcomes = await runTargetedProviderCollection({
          ...params, targets: [target], initialConcurrency: 1, initialLaneKeys: undefined,
          initialGroupKey: undefined, initialGroupLimit: undefined,
        });
        const outcome = outcomes[0];
        if (outcome === undefined) throw new Error("Source outcome unavailable");
        return outcome;
      },
      undefined,
      params.initialConcurrency,
      params.initialLaneKeys,
      params.initialGroupKey,
      params.initialGroupLimit,
    );
    return lanes.map((lane) => lane.result);
  }
  const outcomes = await initialRound(
    params.targets,
    params.collect,
    params.retryPlanKey,
    params.initialConcurrency,
    params.initialLaneKeys,
    params.initialGroupKey,
    params.initialGroupLimit,
  );

  for (let retry = 0; retry < params.retryBudget; retry += 1) {
    const retryable = outcomes.filter(
      (outcome) =>
        outcome.retryStopReason === undefined &&
        params.retryDisposition(outcome.latestAttempt) === "immediate",
    );
    if (retryable.length === 0) {
      break;
    }

    for (const outcome of retryable) {
      const attemptNumber = outcome.attempts.length + 1;
      const retryPlanKey = params.retryPlanKey?.({
        target: outcome.target,
        attemptNumber,
      });
      if (
        retryPlanKey !== undefined &&
        outcome.observedRetryPlanKeys.has(retryPlanKey) &&
        (params.stopDuplicatePlanRetry?.(outcome.latestAttempt) ?? true)
      ) {
        outcome.retryStopReason = "duplicate_plan";
        continue;
      }

      const result = await params.collect(outcome.target, attemptNumber);
      outcome.attempts.push(result);
      if (retryPlanKey !== undefined) {
        outcome.observedRetryPlanKeys.add(retryPlanKey);
      }
      if (params.selectPreferredResult !== undefined) {
        outcome.result = params.selectPreferredResult(outcome.result, result);
      } else {
        outcome.result = result;
      }
      outcome.latestAttempt = result;
    }
  }

  await runReadinessRetries(outcomes, params);

  return outcomes.map((outcome) => ({
    target: outcome.target,
    attempts: outcome.attempts,
    result: outcome.result,
    ...(outcome.retryStopReason === undefined
      ? {}
      : { retryStopReason: outcome.retryStopReason }),
  }));
};

const runReadinessRetries = async <TTarget, TResult>(
  outcomes: readonly MutableOutcome<TTarget, TResult>[],
  params: {
    readonly collect: (
      target: TTarget,
      attemptNumber: number,
    ) => Promise<TResult>;
    readonly selectPreferredResult?: (
      current: TResult,
      candidate: TResult,
    ) => TResult;
    readonly readinessRetry?: ProviderCollectionReadinessRetryPolicy<
      TTarget,
      TResult
    >;
  },
): Promise<void> => {
  const policy = params.readinessRetry;
  if (policy === undefined) {
    return;
  }

  for (const outcome of outcomes) {
    const remainingAttempts = Math.max(
      0,
      policy.maxTotalAttempts - outcome.attempts.length,
    );
    if (remainingAttempts === 0) continue;
    const delays = policy.delaysMs.slice(-remainingAttempts);
    for (const delayMs of delays) {
      // Keep the preferred result for reporting, but a more recent terminal
      // failure must not authorize another readiness retry.
      if (
        !policy.shouldRetry(outcome.target, outcome.result) ||
        (outcome.latestAttempt !== outcome.result &&
          !policy.shouldRetry(outcome.target, outcome.latestAttempt))
      ) {
        break;
      }
      const attemptNumber = outcome.attempts.length + 1;
      policy.onWait?.({ target: outcome.target, delayMs, attemptNumber });
      await (policy.wait ?? wait)(delayMs);
      const result = await params.collect(outcome.target, attemptNumber);
      outcome.attempts.push(result);
      outcome.latestAttempt = result;
      outcome.result =
        params.selectPreferredResult?.(outcome.result, result) ?? result;
      outcome.retryStopReason = undefined;
    }
  }
};

const wait = async (delayMs: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, delayMs));

type MutableOutcome<TTarget, TResult> = {
  readonly target: TTarget;
  readonly attempts: TResult[];
  readonly observedRetryPlanKeys: Set<string>;
  result: TResult;
  latestAttempt: TResult;
  retryStopReason?: "duplicate_plan";
};

const initialRound = async <TTarget, TResult>(
  targets: readonly TTarget[],
  collect: (target: TTarget, attemptNumber: number) => Promise<TResult>,
  retryPlanKey:
    | ((params: {
        readonly target: TTarget;
        readonly attemptNumber: number;
      }) => string | undefined)
    | undefined,
  concurrency = 1,
  laneKeys?: (target: TTarget) => readonly string[],
  groupKey?: (target: TTarget) => string,
  groupLimit?: number,
): Promise<MutableOutcome<TTarget, TResult>[]> => {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 4 ||
      (concurrency > 1 && laneKeys === undefined)) {
    throw new Error('Invalid initial source concurrency or lane configuration');
  }
  if ((groupKey === undefined) !== (groupLimit === undefined) ||
      (groupLimit !== undefined && (!Number.isSafeInteger(groupLimit) || groupLimit < 1 || groupLimit > concurrency))) {
    throw new Error('Invalid initial source group limit');
  }
  const pending = targets.map((target, index) => {
    const keys = laneKeys?.(target) ?? ['sequential'];
    if (!Array.isArray(keys) || keys.length === 0 || keys.some((key) =>
      typeof key !== 'string' || key.length === 0 || key.trim() !== key)) {
      throw new Error('Invalid initial source lane');
    }
    const group = groupKey?.(target);
    if (group !== undefined && (typeof group !== 'string' || group.length === 0 || group.trim() !== group)) {
      throw new Error('Invalid initial source group');
    }
    return { target, index, keys: [...new Set(keys)], group };
  });
  const outcomes: Array<MutableOutcome<TTarget, TResult> | undefined> = new Array(targets.length).fill(undefined);
  const active = new Set<Promise<void>>(), occupied = new Set<string>();
  const groupCounts = new Map<string, number>();
  let failure: { error: unknown } | undefined;
  while (pending.length > 0 || active.size > 0) {
    while (active.size < concurrency) {
      const index = pending.findIndex(({ keys, group }) => keys.every((key) => !occupied.has(key)) &&
        (group === undefined || (groupCounts.get(group) ?? 0) < groupLimit!));
      if (index < 0) break;
      const next = pending.splice(index, 1)[0]!;
      for (const key of next.keys) occupied.add(key);
      if (next.group !== undefined) groupCounts.set(next.group, (groupCounts.get(next.group) ?? 0) + 1);
      const operation = Promise.resolve().then(async () => {
        const result = await collect(next.target, 1);
        const initialPlanKey = retryPlanKey?.({ target: next.target, attemptNumber: 1 });
        outcomes[next.index] = { target: next.target, attempts: [result],
          observedRetryPlanKeys: new Set(initialPlanKey === undefined ? [] : [initialPlanKey]),
          result, latestAttempt: result };
      }).catch((error: unknown) => { failure ??= { error }; }).finally(() => {
        for (const key of next.keys) occupied.delete(key);
        if (next.group !== undefined) {
          const remaining = (groupCounts.get(next.group) ?? 1) - 1;
          if (remaining === 0) groupCounts.delete(next.group);
          else groupCounts.set(next.group, remaining);
        }
        active.delete(operation);
      });
      active.add(operation);
    }
    if (active.size === 0) break;
    await Promise.race(active);
  }
  if (failure !== undefined) throw failure.error;
  return outcomes.map((outcome) => {
    if (outcome === undefined) throw new Error('Initial source outcome unavailable');
    return outcome;
  });
};
