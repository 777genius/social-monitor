import { runTargetedProviderCollection } from "./targeted-provider-collection";

type Result = {
  readonly provider: string;
  readonly disposition: "none" | "immediate" | "deferred";
  readonly accepted?: number;
};

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((accept, decline) => { resolve = accept; reject = decline; });
  return { promise, resolve, reject };
}

async function within<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Synthetic source did not make progress')), 2_000);
    })]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

describe("runTargetedProviderCollection", () => {
  it.each([0, 5, 1.5, Number.NaN])('rejects invalid initial concurrency %s before starting work', async (initialConcurrency) => {
    const collect = jest.fn(async (provider: string): Promise<Result> => ({ provider, disposition: 'none' }));
    await expect(runTargetedProviderCollection({ targets: ['a'], retryBudget: 0, initialConcurrency,
      initialLaneKeys: (target) => [target], collect, retryDisposition: (result) => result.disposition }))
      .rejects.toThrow('Invalid initial source concurrency or lane configuration');
    expect(collect).not.toHaveBeenCalled();
  });
  it('requires explicit nonempty lanes before starting parallel work', async () => {
    const collect = jest.fn(async (provider: string): Promise<Result> => ({ provider, disposition: 'none' }));
    const common = { targets: ['a'], retryBudget: 0, initialConcurrency: 2, collect,
      retryDisposition: (result: Result) => result.disposition };
    await expect(runTargetedProviderCollection(common)).rejects.toThrow('Invalid initial source concurrency or lane configuration');
    await expect(runTargetedProviderCollection({ ...common, initialLaneKeys: () => [] })).rejects.toThrow('Invalid initial source lane');
    expect(collect).not.toHaveBeenCalled();
  });
  it.each([0, 5, 1.5, Number.NaN])('rejects invalid provider group capacity %s', async (initialGroupLimit) => {
    const collect = jest.fn(async (provider: string): Promise<Result> => ({ provider, disposition: 'none' }));
    await expect(runTargetedProviderCollection({ targets: ['a'], retryBudget: 0, initialConcurrency: 4,
      initialLaneKeys: (target) => [target], initialGroupKey: () => 'provider', initialGroupLimit,
      collect, retryDisposition: (result) => result.disposition })).rejects.toThrow('Invalid initial source group limit');
    expect(collect).not.toHaveBeenCalled();
  });

  it('releases a group slot after a source fails', async () => {
    const calls: string[] = [];
    const operation = runTargetedProviderCollection({ targets: ['a', 'b'], retryBudget: 0, initialConcurrency: 2,
      initialLaneKeys: (target) => [target], initialGroupKey: () => 'provider', initialGroupLimit: 1,
      collect: async (source): Promise<Result> => {
        calls.push(source);
        if (source === 'a') throw new Error('synthetic failure');
        return { provider: source, disposition: 'none' };
      }, retryDisposition: (result) => result.disposition });
    await expect(operation).rejects.toThrow('synthetic failure');
    expect(calls).toEqual(['a', 'b']);
  });

  it("finishes an independent initial target while another remains suspended", async () => {
    const holdA = deferred<void>(), completedB = deferred<void>();
    let aFinished = false;
    const pending = runTargetedProviderCollection({
      targets: ["a", "b"], retryBudget: 0, initialConcurrency: 2,
      initialLaneKeys: (target) => [target],
      collect: async (target): Promise<Result> => {
        if (target === "a") { await holdA.promise; aFinished = true; }
        else completedB.resolve();
        return { provider: target, disposition: "none" };
      },
      retryDisposition: (result) => result.disposition,
    });
    try {
      await within(completedB.promise);
      expect(aFinished).toBe(false);
    } finally { holdA.resolve(); await pending; }
    expect((await pending).map((outcome) => outcome.target)).toEqual(["a", "b"]);
  });

  it("serializes overlapping lane keys and returns input order after reverse completion", async () => {
    const releaseA = deferred<void>(), startedB = deferred<void>(), startedC = deferred<void>();
    const events: string[] = [];
    const pending = runTargetedProviderCollection({
      targets: ["a", "b", "c"], retryBudget: 0, initialConcurrency: 2,
      initialLaneKeys: (target) => target === "a" ? ["provider-a", "binding-shared"]
        : target === "b" ? ["provider-b"] : ["provider-c", "binding-shared"],
      collect: async (target): Promise<Result> => {
        events.push(`${target}:start`);
        if (target === "a") await releaseA.promise;
        if (target === "b") startedB.resolve();
        if (target === "c") startedC.resolve();
        events.push(`${target}:finish`);
        return { provider: target, disposition: "none" };
      },
      retryDisposition: (result) => result.disposition,
    });
    try {
      await within(startedB.promise);
      expect(events).toContain("a:start");
      expect(events).not.toContain("c:start");
    } finally { releaseA.resolve(); await pending; }
    await startedC.promise;
    const outcomes = await pending;
    expect(events.indexOf("b:finish")).toBeLessThan(events.indexOf("a:finish"));
    expect(events.indexOf("a:finish")).toBeLessThan(events.indexOf("c:start"));
    expect(outcomes.map((outcome) => outcome.target)).toEqual(["a", "b", "c"]);
  });

  it("runs remaining independent work after a failure and waits for active work", async () => {
    const releaseA = deferred<void>(), failB = deferred<void>(), startedA = deferred<void>(), startedB = deferred<void>(), startedC = deferred<void>();
    const failure = new Error("synthetic collect failure"), calls: string[] = [];
    let settled = false;
    const pending = runTargetedProviderCollection({
      targets: ["a", "b", "c"], retryBudget: 0, initialConcurrency: 2,
      initialLaneKeys: (target) => [target],
      collect: async (target): Promise<Result> => {
        calls.push(target);
        if (target === "a") { startedA.resolve(); await releaseA.promise; }
        if (target === "b") { startedB.resolve(); await failB.promise; }
        if (target === "c") startedC.resolve();
        return { provider: target, disposition: "none" };
      },
      retryDisposition: (result) => result.disposition,
    });
    const settledOutcome = pending.then(
      () => { settled = true; return undefined; },
      (error: unknown) => { settled = true; return error; },
    );
    try {
      await within(Promise.all([startedA.promise, startedB.promise]));
      failB.reject(failure);
      await within(startedC.promise);
      expect(settled).toBe(false);
      expect([...calls].sort()).toEqual(["a", "b", "c"]);
    } finally { failB.reject(failure); releaseA.resolve(); await settledOutcome; }
    expect(await settledOutcome).toBe(failure);
    expect([...calls].sort()).toEqual(["a", "b", "c"]);
  });

  it("retries an independent source while another source is suspended", async () => {
    const release = deferred<void>(), retried = deferred<void>();
    const calls: string[] = [];
    const pending = runTargetedProviderCollection({ targets: ["held", "healthy"], retryBudget: 1,
      initialConcurrency: 2, initialLaneKeys: (target) => [target],
      collect: async (target, attempt): Promise<Result> => {
        calls.push(`${target}:${attempt}`);
        if (target === "held") await release.promise;
        if (target === "healthy" && attempt === 2) retried.resolve();
        return { provider: target, disposition: target === "healthy" && attempt === 1 ? "immediate" : "none" };
      }, retryDisposition: (result) => result.disposition,
    });
    try { await within(retried.promise); expect(calls).toContain("healthy:2"); }
    finally { release.resolve(); await pending; }
    expect((await pending).map((outcome) => outcome.attempts.length)).toEqual([1, 2]);
  });

  it("retries only the provider that missed its SLO", async () => {
    const calls: string[] = [];
    const outcomes = await runTargetedProviderCollection({
      targets: ["reddit", "rss", "x-twitter"],
      retryBudget: 1,
      async collect(provider, attemptNumber): Promise<Result> {
        calls.push(`${provider}:${attemptNumber}`);
        return {
          provider,
          disposition:
            provider === "reddit" && attemptNumber === 1
              ? "immediate"
              : provider === "x-twitter"
                ? "deferred"
                : "none",
        };
      },
      retryDisposition: (result) => result.disposition,
    });

    expect(calls).toEqual(["reddit:1", "rss:1", "x-twitter:1", "reddit:2"]);
    expect(outcomes.map((outcome) => outcome.attempts.length)).toEqual([
      2, 1, 1,
    ]);
  });

  it("stops after the bounded retry budget", async () => {
    let calls = 0;
    await runTargetedProviderCollection({
      targets: ["reddit"],
      retryBudget: 2,
      async collect(provider): Promise<Result> {
        calls += 1;
        return { provider, disposition: "immediate" };
      },
      retryDisposition: (result) => result.disposition,
    });

    expect(calls).toBe(3);
  });

  it("stops a successful provider before repeating an identical retry plan", async () => {
    let calls = 0;
    const outcomes = await runTargetedProviderCollection({
      targets: ["x-twitter"],
      retryBudget: 2,
      async collect(provider): Promise<Result> {
        calls += 1;
        return { provider, disposition: "immediate", accepted: 17 };
      },
      retryDisposition: (result) => result.disposition,
      retryPlanKey: () => "same-x-plan",
      stopDuplicatePlanRetry: (result) => (result.accepted ?? 0) > 0,
    });

    expect(calls).toBe(1);
    expect(outcomes[0]?.attempts).toHaveLength(1);
    expect(outcomes[0]?.retryStopReason).toBe("duplicate_plan");
  });

  it("allows one identical-plan retry after a failed attempt", async () => {
    let calls = 0;
    const outcomes = await runTargetedProviderCollection({
      targets: ["x-twitter"],
      retryBudget: 2,
      async collect(provider, attemptNumber): Promise<Result> {
        calls += 1;
        return {
          provider,
          disposition: "immediate",
          accepted: attemptNumber === 1 ? 0 : 17,
        };
      },
      retryDisposition: (result) => result.disposition,
      retryPlanKey: () => "same-x-plan",
      stopDuplicatePlanRetry: (result) => (result.accepted ?? 0) > 0,
    });

    expect(calls).toBe(2);
    expect(outcomes[0]?.attempts).toHaveLength(2);
    expect(outcomes[0]?.retryStopReason).toBe("duplicate_plan");
  });

  it("lets callers keep a useful result when a later retry is rate limited", async () => {
    const outcomes = await runTargetedProviderCollection({
      targets: ["x-twitter"],
      retryBudget: 2,
      async collect(provider, attemptNumber): Promise<Result> {
        return attemptNumber === 1
          ? { provider, disposition: "immediate", accepted: 17 }
          : { provider, disposition: "deferred", accepted: 0 };
      },
      retryDisposition: (result) => result.disposition,
      selectPreferredResult: (current, candidate) =>
        (candidate.accepted ?? 0) > (current.accepted ?? 0)
          ? candidate
          : current,
    });

    expect(outcomes[0]?.attempts).toHaveLength(2);
    expect(outcomes[0]?.result).toEqual({
      provider: "x-twitter",
      disposition: "immediate",
      accepted: 17,
    });
  });

  it("lets callers retain a better result after a failed immediate retry", async () => {
    const outcomes = await runTargetedProviderCollection({
      targets: ["x-twitter"],
      retryBudget: 1,
      async collect(provider, attemptNumber): Promise<Result> {
        return attemptNumber === 1
          ? { provider, disposition: "immediate", accepted: 17 }
          : { provider, disposition: "immediate", accepted: 0 };
      },
      retryDisposition: (result) => result.disposition,
      selectPreferredResult: (current, candidate) =>
        (candidate.accepted ?? 0) > (current.accepted ?? 0)
          ? candidate
          : current,
    });

    expect(outcomes[0]?.attempts).toHaveLength(2);
    expect(outcomes[0]?.result.accepted).toBe(17);
  });

  it("replaces a retryable result when the retry meets its SLO", async () => {
    const outcomes = await runTargetedProviderCollection({
      targets: ["reddit"],
      retryBudget: 1,
      async collect(provider, attemptNumber): Promise<Result> {
        return {
          provider,
          disposition: attemptNumber === 1 ? "immediate" : "none",
          accepted: attemptNumber === 1 ? 10 : 25,
        };
      },
      retryDisposition: (result) => result.disposition,
    });

    expect(outcomes[0]?.result).toEqual({
      provider: "reddit",
      disposition: "none",
      accepted: 25,
    });
  });

  it("retries an incomplete successful X plan after bounded readiness delays", async () => {
    const waits: number[] = [];
    const acceptedByAttempt = [17, 18, 29];
    const outcomes = await runTargetedProviderCollection({
      targets: ["x-twitter"],
      retryBudget: 2,
      async collect(provider, attemptNumber): Promise<Result> {
        const accepted = acceptedByAttempt[attemptNumber - 1] ?? 0;
        return {
          provider,
          disposition: accepted >= 20 ? "none" : "immediate",
          accepted,
        };
      },
      retryDisposition: (result) => result.disposition,
      retryPlanKey: () => "same-x-plan",
      stopDuplicatePlanRetry: (result) => (result.accepted ?? 0) > 0,
      selectPreferredResult: (current, candidate) =>
        (candidate.accepted ?? 0) > (current.accepted ?? 0)
          ? candidate
          : current,
      readinessRetry: {
        delaysMs: [10, 20],
        maxTotalAttempts: 3,
        shouldRetry: (_, result) => (result.accepted ?? 0) < 20,
        wait: async (delayMs) => {
          waits.push(delayMs);
        },
      },
    });

    expect(waits).toEqual([10, 20]);
    expect(outcomes[0]?.attempts).toHaveLength(3);
    expect(outcomes[0]?.result.accepted).toBe(29);
    expect(outcomes[0]?.retryStopReason).toBeUndefined();
  });

  it("stops readiness retries as soon as the provider passes", async () => {
    const waits: number[] = [];
    const outcomes = await runTargetedProviderCollection({
      targets: ["x-twitter"],
      retryBudget: 1,
      async collect(provider, attemptNumber): Promise<Result> {
        return {
          provider,
          disposition: attemptNumber === 1 ? "immediate" : "none",
          accepted: attemptNumber === 1 ? 17 : 20,
        };
      },
      retryDisposition: (result) => result.disposition,
      retryPlanKey: () => "same-x-plan",
      stopDuplicatePlanRetry: () => true,
      readinessRetry: {
        delaysMs: [10, 20],
        maxTotalAttempts: 3,
        shouldRetry: (_, result) => (result.accepted ?? 0) < 20,
        wait: async (delayMs) => {
          waits.push(delayMs);
        },
      },
    });

    expect(waits).toEqual([10]);
    expect(outcomes[0]?.attempts).toHaveLength(2);
    expect(outcomes[0]?.result.accepted).toBe(20);
  });

  it("never spends readiness retries after the immediate budget is exhausted", async () => {
    const calls: number[] = [];
    const waits: number[] = [];
    const outcomes = await runTargetedProviderCollection({
      targets: ["x-twitter"],
      retryBudget: 2,
      async collect(provider, attemptNumber): Promise<Result> {
        calls.push(attemptNumber);
        return { provider, disposition: "immediate", accepted: 0 };
      },
      retryDisposition: (result) => result.disposition,
      retryPlanKey: () => "same-x-plan",
      stopDuplicatePlanRetry: () => false,
      readinessRetry: {
        delaysMs: [10, 20],
        maxTotalAttempts: 3,
        shouldRetry: () => true,
        wait: async (delayMs) => {
          waits.push(delayMs);
        },
      },
    });

    expect(calls).toEqual([1, 2, 3]);
    expect(waits).toEqual([]);
    expect(outcomes[0]?.attempts).toHaveLength(3);
  });

  it("uses the final readiness delay when immediate retries consumed the budget", async () => {
    const waits: number[] = [];
    const outcomes = await runTargetedProviderCollection({
      targets: ["x-twitter"],
      retryBudget: 2,
      async collect(provider, attemptNumber): Promise<Result> {
        const accepted = [0, 17, 29][attemptNumber - 1] ?? 0;
        return {
          provider,
          disposition: accepted >= 20 ? "none" : "immediate",
          accepted,
        };
      },
      retryDisposition: (result) => result.disposition,
      retryPlanKey: () => "same-x-plan",
      stopDuplicatePlanRetry: (result) => (result.accepted ?? 0) > 0,
      readinessRetry: {
        delaysMs: [10, 20],
        maxTotalAttempts: 3,
        shouldRetry: (_, result) => (result.accepted ?? 0) < 20,
        wait: async (delayMs) => {
          waits.push(delayMs);
        },
      },
    });

    expect(waits).toEqual([20]);
    expect(outcomes[0]?.attempts).toHaveLength(3);
    expect(outcomes[0]?.result.accepted).toBe(29);
  });
});
