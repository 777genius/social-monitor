/** Aggregate RSS outcome counts; never contains URLs, error text or feed data. */
export type RssFeedDiagnostics = {
  readonly requestedFeeds: number;
  readonly failedFeeds: number;
  readonly notModifiedFeeds: number;
  readonly emptyFeeds: number;
  readonly feedsWithItems: number;
  readonly truncatedFeeds: number;
  readonly rejectedEntries: number;
  readonly limitWarnings: number;
  readonly normalizationWarnings: number;
  readonly historicalWarnings: number;
  readonly recencyWarnings: number;
  readonly entityWarnings: number;
};

/** Explicit allowlist: provider data and error strings cannot enter scan metadata. */
export const safeRssFeedDiagnostics = (value: unknown): RssFeedDiagnostics | undefined => {
  try {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
    const source = value as Readonly<Record<string, unknown>>;
    const keys = ["requestedFeeds", "failedFeeds", "notModifiedFeeds", "emptyFeeds",
      "feedsWithItems", "truncatedFeeds", "rejectedEntries", "limitWarnings", "normalizationWarnings",
      "historicalWarnings", "recencyWarnings", "entityWarnings"] as const;
    const entries = keys.map((key) => [key, source[key]] as const);
    if (entries.some(([, count]) => typeof count !== "number" ||
        !Number.isSafeInteger(count) || count < 0 || count > 1_000_000)) return undefined;
    const values = Object.fromEntries(entries) as Record<(typeof keys)[number], number>;
    if (values.requestedFeeds < 1 || values.requestedFeeds > 1000 ||
        values.failedFeeds + values.notModifiedFeeds + values.emptyFeeds + values.feedsWithItems !== values.requestedFeeds ||
        values.truncatedFeeds > values.notModifiedFeeds + values.emptyFeeds + values.feedsWithItems) return undefined;
    return values;
  } catch {
    return undefined;
  }
};
