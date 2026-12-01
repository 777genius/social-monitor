import { SourceFetchError } from "../../ports";
import { buildScanFailureMetadata, shouldEnqueueScanRetry } from "./scan-execution-failure";

describe("recorded provider failure metadata", () => {
  const base = { providerKey: "x-twitter", kind: "rate_limited", retryable: true } as const;

  it("preserves classification even when provider cooldown metadata is malformed", () => {
    for (const retryAfterMs of [0, -1, Number.NaN, Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      for (const rateLimitResetAt of [new Date(Number.NaN), new Date(-1)]) {
        const error = new SourceFetchError({
          ...base, message: "Provider rate limit", retryAfterMs, rateLimitResetAt,
        });
        expect(buildScanFailureMetadata(error)).toEqual(base);
        expect(shouldEnqueueScanRetry(error)).toBe(false);
      }
    }
  });

  it("retains valid cooldown fields independently of malformed ones", () => {
    const validReset = new Date("2026-11-30T16:45:00.000Z");
    const makeError = (retryAfterMs: number, rateLimitResetAt: Date) =>
      new SourceFetchError({ ...base, message: "Provider rate limit", retryAfterMs, rateLimitResetAt });
    expect(buildScanFailureMetadata(makeError(1000, new Date(Number.NaN))))
      .toEqual({ ...base, retryAfterMs: 1000 });
    expect(buildScanFailureMetadata(makeError(-1, validReset)))
      .toEqual({ ...base, rateLimitResetAt: validReset.toISOString() });
    expect(buildScanFailureMetadata(makeError(1000, validReset)))
      .toEqual({ ...base, retryAfterMs: 1000, rateLimitResetAt: validReset.toISOString() });
  });
});
