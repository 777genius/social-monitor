import { collectionProviderFailureRetryAt } from "./provider-collection-failure";

// The host deadline is the latest safe start time, leaving room for collection
// and receipt before its watchdog. Missing or invalid deadlines fail closed.
const resetBufferMs = 5_000;
const maxTimerDelayMs = 2_147_483_647;

export function xRateLimitRetryAt(error: unknown, now: number): number | undefined {
  return collectionProviderFailureRetryAt(error, "x-twitter", now);
}

export function parseScheduledXRetryDeadline(
  value: string | undefined,
): number | undefined {
  if (value === undefined || !/^[1-9]\d*$/.test(value)) return undefined;
  const deadline = Number(value);
  return Number.isSafeInteger(deadline) ? deadline : undefined;
}

export async function retryScheduledXOnce<T>(params: {
  readonly resetAt: number | undefined;
  readonly deadlineAt: number | undefined;
  readonly collect: () => Promise<T>;
  readonly now?: () => number;
  readonly wait?: (ms: number) => Promise<void>;
}): Promise<T | undefined> {
  const now = params.now ?? Date.now;
  const reset = params.resetAt;
  const deadline = params.deadlineAt;
  if (
    reset === undefined ||
    deadline === undefined ||
    !Number.isSafeInteger(reset) ||
    !Number.isSafeInteger(deadline) ||
    reset < 0 ||
    deadline <= 0
  ) {
    return undefined;
  }

  const earliestStart = reset + resetBufferMs;
  const current = now();
  if (
    !Number.isSafeInteger(earliestStart) ||
    !Number.isSafeInteger(current)
  ) {
    return undefined;
  }
  const retryAt = Math.max(current, earliestStart);
  const delay = retryAt - current;
  if (
    retryAt > deadline ||
    !Number.isSafeInteger(delay) ||
    delay < 0 ||
    delay > maxTimerDelayMs
  ) {
    return undefined;
  }

  const wait = params.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  await wait(delay);
  const resumed = now();
  // A stalled process or clock adjustment must not start after the deadline.
  if (!Number.isSafeInteger(resumed) || resumed < earliestStart || resumed > deadline) {
    return undefined;
  }
  return params.collect();
}
