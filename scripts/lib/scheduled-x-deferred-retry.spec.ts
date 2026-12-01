import { buildScanFailureMetadata } from "@social-monitor/ingestion/features/execute-scan/scan-execution-failure";
import { recordedScanFailure } from "@social-monitor/ingestion/features/execute-scan/scan-failure-recording";
import { SourceFetchError } from "@social-monitor/ingestion/ports";

import {
  parseScheduledXRetryDeadline,
  retryScheduledXOnce,
  xRateLimitRetryAt,
} from "./scheduled-x-deferred-retry";

describe("scheduled X deferred retry", () => {
  it("uses the recorded provider reset and retries once only after the buffer", async () => {
    let now = 1_000_000;
    const collect = jest.fn(async () => "recovered");
    const wait = jest.fn(async (ms: number) => { now += ms; });
    const sourceError = new SourceFetchError({ providerKey: "x-twitter", kind: "rate_limited",
      retryable: true, message: "limited", retryAfterMs: 1_000,
      rateLimitResetAt: new Date(now + 600_000) });
    const recorded = recordedScanFailure("scan", "provider unavailable", "dead_lettered",
      buildScanFailureMetadata(sourceError));
    const result = await retryScheduledXOnce({ resetAt: xRateLimitRetryAt(recorded, now),
      deadlineAt: now + 2_700_000, collect, now: () => now, wait });
    expect(result).toBe("recovered");
    expect(wait).toHaveBeenCalledWith(605_000);
    expect(collect).toHaveBeenCalledTimes(1);
  });

  it("leaves a late reset deferred and does not wait or collect", async () => {
    const wait = jest.fn();
    const collect = jest.fn();
    expect(await retryScheduledXOnce({ resetAt: 1_500_000, deadlineAt: 1_400_000,
      now: () => 1_000_000, wait, collect })).toBeUndefined();
    expect(wait).not.toHaveBeenCalled();
    expect(collect).not.toHaveBeenCalled();
  });

  it("does not collect if the process resumes after its deadline", async () => {
    let now = 1_000_000;
    const collect = jest.fn();
    expect(await retryScheduledXOnce({ resetAt: 1_100_000, deadlineAt: 1_200_000,
      now: () => now, wait: async () => { now = 1_200_001; }, collect })).toBeUndefined();
    expect(collect).not.toHaveBeenCalled();
  });

  it("uses retry-after only when reset is absent and the failure is retryable", () => {
    const error = new SourceFetchError({ providerKey: "x-twitter", kind: "rate_limited",
      retryable: true, message: "limited", retryAfterMs: 600_000 });
    expect(xRateLimitRetryAt(error, 1_000_000)).toBe(1_600_000);
    const unavailable = new SourceFetchError({ providerKey: "x-twitter", kind: "unavailable",
      retryable: true, message: "unavailable", retryAfterMs: 600_000 });
    expect(xRateLimitRetryAt(unavailable, 1_000_000)).toBeUndefined();
    const nonRetryable = new SourceFetchError({ providerKey: "x-twitter", kind: "rate_limited",
      retryable: false, message: "limited", retryAfterMs: 600_000 });
    expect(xRateLimitRetryAt(nonRetryable, 1_000_000)).toBeUndefined();
    const otherProvider = new SourceFetchError({ providerKey: "reddit", kind: "rate_limited",
      retryable: true, message: "limited", retryAfterMs: 600_000 });
    expect(xRateLimitRetryAt(otherProvider, 1_000_000)).toBeUndefined();
  });

  it.each([
    undefined, "", "0", "-1", "1.5", "1e12", " 1700000000000", "9007199254740992",
  ])("rejects an invalid host deadline: %s", (value) => {
    expect(parseScheduledXRetryDeadline(value)).toBeUndefined();
  });

  it("accepts only a positive safe-integer epoch deadline", () => {
    expect(parseScheduledXRetryDeadline("1796040000000")).toBe(1_796_040_000_000);
  });
});
