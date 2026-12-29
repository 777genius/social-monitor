import { SourceFetchError, type ProviderFailureKind } from "@social-monitor/ingestion/ports";
import { DomainError } from "@social-monitor/shared-kernel";

const failureKinds: readonly ProviderFailureKind[] = [
  "rate_limited", "auth_failed", "unavailable", "invalid_query", "unknown",
];

type NormalizedProviderFailure = {
  readonly kind: ProviderFailureKind;
  readonly retryable?: boolean;
  readonly retryAfterMs?: number;
  readonly rateLimitResetAt?: number;
};

const isFailureKind = (value: unknown): value is ProviderFailureKind =>
  typeof value === "string" && failureKinds.includes(value as ProviderFailureKind);

const safeRetryAfter = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;

const safeResetAt = (value: unknown): number | undefined => {
  const timestamp = value instanceof Date
    ? value.getTime()
    : typeof value === "string"
      ? Date.parse(value)
      : Number.NaN;
  return Number.isSafeInteger(timestamp) && timestamp >= 0 ? timestamp : undefined;
};

const readRecordedProviderFailure = (
  error: unknown,
  providerKey: string,
): NormalizedProviderFailure | undefined => {
  if (error instanceof SourceFetchError) {
    if (error.providerKey !== providerKey || !isFailureKind(error.kind)) {
      return undefined;
    }
    return {
      kind: error.kind,
      retryable: error.retryable,
      ...(safeRetryAfter(error.retryAfterMs) === undefined
        ? {}
        : { retryAfterMs: safeRetryAfter(error.retryAfterMs) }),
      ...(safeResetAt(error.rateLimitResetAt) === undefined
        ? {}
        : { rateLimitResetAt: safeResetAt(error.rateLimitResetAt) }),
    };
  }

  if (
    !(error instanceof DomainError) ||
    error.code !== "external.dependency_unavailable" ||
    error.details.reason !== "scan_failure_recorded"
  ) {
    return undefined;
  }

  const metadata = error.details.failureMetadata;
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) {
    return undefined;
  }
  const value = metadata as Record<string, unknown>;
  if (value.providerKey !== providerKey || !isFailureKind(value.kind)) {
    return undefined;
  }

  return {
    kind: value.kind,
    ...(typeof value.retryable === "boolean" ? { retryable: value.retryable } : {}),
    ...(safeRetryAfter(value.retryAfterMs) === undefined
      ? {}
      : { retryAfterMs: safeRetryAfter(value.retryAfterMs) }),
    ...(safeResetAt(value.rateLimitResetAt) === undefined
      ? {}
      : { rateLimitResetAt: safeResetAt(value.rateLimitResetAt) }),
  };
};

/** Read only validated structured metadata produced by a recorded scan failure. */
export const collectionProviderFailureKind = (
  error: unknown,
  providerKey: string,
): ProviderFailureKind =>
  readRecordedProviderFailure(error, providerKey)?.kind ?? "unknown";

/** Only trusted, provider-matched metadata may prohibit another attempt. */
export const collectionProviderFailureRetryable = (
  error: unknown,
  providerKey: string,
): boolean | undefined => readRecordedProviderFailure(error, providerKey)?.retryable;

/** Return a safe absolute retry time only for a matching, explicitly retryable rate limit. */
export const collectionProviderFailureRetryAt = (
  error: unknown,
  providerKey: string,
  now: number,
): number | undefined => {
  const failure = readRecordedProviderFailure(error, providerKey);
  if (failure?.kind !== "rate_limited" || failure.retryable !== true || !Number.isSafeInteger(now)) {
    return undefined;
  }
  // A stale absolute reset must not shorten a still-active relative cooldown.
  const retryAfterAt =
    failure.retryAfterMs === undefined
      ? undefined
      : now + failure.retryAfterMs;
  if (
    failure.retryAfterMs !== undefined &&
    (retryAfterAt === undefined || !Number.isSafeInteger(retryAfterAt))
  ) {
    return undefined;
  }
  if (failure.rateLimitResetAt !== undefined && retryAfterAt !== undefined) {
    return Math.max(failure.rateLimitResetAt, retryAfterAt);
  }
  return failure.rateLimitResetAt ?? retryAfterAt;
};
