const RSS_COUNTER_KEYS = ["requestedFeeds", "failedFeeds", "notModifiedFeeds", "emptyFeeds",
  "feedsWithItems", "truncatedFeeds", "rejectedEntries", "limitWarnings", "normalizationWarnings",
  "historicalWarnings", "recencyWarnings", "entityWarnings"] as const;
type RssCounter = (typeof RSS_COUNTER_KEYS)[number];
const COUNTER_LIMIT = 1_000_000;

/** Aggregate observations; an overflowed counter means its actual value exceeds the displayed limit. */
export type RssFeedDiagnostics = (Readonly<Record<RssCounter, number>> & {
  readonly overflowedCounters?: readonly RssCounter[];
}) | { readonly observationFailed: 1 };

/** Explicit allowlist: provider data and error strings cannot enter scan metadata. */
export const safeRssFeedDiagnostics = (value: unknown): RssFeedDiagnostics | undefined => {
  try {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
    const source = value as Readonly<Record<string, unknown>>;
    if (source.observationFailed !== undefined) {
      return source.observationFailed === 1 ? { observationFailed: 1 } : undefined;
    }
    const entries = RSS_COUNTER_KEYS.map((key) => [key, source[key]] as const);
    if (entries.some(([, count]) => typeof count !== "number" || !Number.isSafeInteger(count) || count < 0)) return undefined;
    const values = Object.fromEntries(entries) as Record<RssCounter, number>;
    const suppliedOverflow = source.overflowedCounters;
    if (suppliedOverflow !== undefined && (!Array.isArray(suppliedOverflow) ||
      suppliedOverflow.length > RSS_COUNTER_KEYS.length || suppliedOverflow.some((key) =>
        typeof key !== "string" || !RSS_COUNTER_KEYS.includes(key as RssCounter)) ||
      new Set(suppliedOverflow).size !== suppliedOverflow.length)) return undefined;
    const overflow = new Set<RssCounter>(suppliedOverflow as RssCounter[] | undefined);
    if ([...overflow].some((key) => values[key] !== COUNTER_LIMIT)) return undefined;
    if (values.requestedFeeds === 0 && (overflow.size !== 0 || RSS_COUNTER_KEYS.some((key) => values[key] !== 0))) return undefined;
    // Validate exact counters, or intervals if a previous sanitization already saturated them.
    const min = (key: RssCounter): bigint => BigInt(values[key]) + (overflow.has(key) ? 1n : 0n);
    const max = (key: RssCounter): bigint => overflow.has(key) ? BigInt(Number.MAX_SAFE_INTEGER) : BigInt(values[key]);
    const categories: RssCounter[] = ["failedFeeds", "notModifiedFeeds", "emptyFeeds", "feedsWithItems"];
    const successes: RssCounter[] = ["notModifiedFeeds", "emptyFeeds", "feedsWithItems"];
    const sum = (keys: RssCounter[], bound: (key: RssCounter) => bigint): bigint =>
      keys.reduce((total, key) => total + bound(key), 0n);
    if (min("requestedFeeds") > sum(categories, max) ||
      max("requestedFeeds") < sum(categories, min) || min("truncatedFeeds") > sum(successes, max)) return undefined;
    for (const key of RSS_COUNTER_KEYS) {
      if (values[key] > COUNTER_LIMIT) { values[key] = COUNTER_LIMIT; overflow.add(key); }
    }
    return overflow.size === 0 ? values : { ...values, overflowedCounters: RSS_COUNTER_KEYS.filter((key) => overflow.has(key)) };
  } catch {
    return undefined;
  }
};
