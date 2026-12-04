import { createHash } from 'node:crypto';
import type { RssFeedContinuation, RssFeedItem, RssReadFeedOptions, RssReadFeedResult } from './rss-client.port';
import { normalizeItem } from './rss-source-item-mapping';
import { filterItemsForWindow } from './rss-source-window';

export const maximumRssCursorBytes = 512 * 1024;
export const maximumRssSeenItems = 4096;
export const maximumRssFeeds = 32;
const digest = (value: string): string => createHash('sha256').update(value).digest('hex');

/** Same publication identity as projection; skipped entries still make progress. */
export const rssContinuationItemKey = (item: RssFeedItem, feedUrl: string): string =>
  digest(normalizeItem(item, 0, feedUrl)[0]?.externalId ??
    JSON.stringify([item.guid, item.link, item.title, item.content, item.publishedAt?.toISOString()]));

export const readRssContinuation = (value: unknown): RssFeedContinuation | undefined => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const hash = (candidate: unknown): candidate is string =>
    typeof candidate === 'string' && /^[a-f0-9]{64}$/u.test(candidate);
  if (!hash(record.scope) || !hash(record.snapshot) || !Array.isArray(record.seen) ||
      record.seen.length > maximumRssSeenItems || !record.seen.every(hash) ||
      new Set(record.seen).size !== record.seen.length ||
      (record.cutoff !== undefined && (typeof record.cutoff !== 'number' ||
        !Number.isSafeInteger(record.cutoff))) ||
      (record.coverageUnknown !== undefined && record.coverageUnknown !== true)) return undefined;
  return { scope: record.scope, snapshot: record.snapshot, seen: record.seen,
    ...(typeof record.cutoff === 'number' ? { cutoff: record.cutoff } : {}),
    ...(record.coverageUnknown === true ? { coverageUnknown: true } : {}) };
};

/** Select after identity dedupe and full-document age filtering, before limiting. */
export const selectRssFeedPage = (
  feedUrl: string, entries: readonly RssFeedItem[], limit: number, options: RssReadFeedOptions,
): Pick<RssReadFeedResult, 'items' | 'truncated' | 'continuation' | 'coverageUnknown' |
  'newestPublishedAt' | 'recencyFiltered'> => {
  const scope = digest(JSON.stringify([feedUrl, options.targetPublishedWindow?.startInclusive.toISOString(),
    options.targetPublishedWindow?.endExclusive.toISOString(), options.maxItemAgeHours]));
  const previous = options.continuation?.scope === scope ? options.continuation : undefined;
  const matching = filterItemsForWindow(entries, undefined, options.targetPublishedWindow);
  const timestamps = matching.flatMap(item => item.publishedAt === undefined ? [] : [item.publishedAt.getTime()]);
  const newest = timestamps.length === 0 ? undefined : timestamps.reduce((left, right) => Math.max(left, right));
  const cutoff = options.targetPublishedWindow !== undefined || options.maxItemAgeHours === undefined
    ? undefined : Math.max(previous?.cutoff ?? -Infinity,
      newest === undefined ? -Infinity : newest - options.maxItemAgeHours * 3_600_000);
  const eligible = Number.isFinite(cutoff)
    ? matching.filter(item => item.publishedAt === undefined || item.publishedAt.getTime() >= cutoff!) : matching;
  const unique = new Map<string, RssFeedItem>();
  for (const item of eligible) {
    const key = rssContinuationItemKey(item, feedUrl);
    if (!unique.has(key)) unique.set(key, item);
  }
  const snapshot = digest(JSON.stringify([...new Set(matching.map(item =>
    rssContinuationItemKey(item, feedUrl)))].sort()));
  const seen = new Set(previous?.seen);
  const pending = [...unique].filter(([key]) => !seen.has(key)).map(([, item]) => item);
  const boundedLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 100) : 1;
  const coverageUnknown = options.coverageUnknown === true || previous?.coverageUnknown === true ||
    (previous !== undefined && previous.snapshot !== snapshot);
  return {
    items: pending.slice(0, boundedLimit),
    ...(pending.length > boundedLimit ? { truncated: true } : {}),
    ...(newest === undefined ? {} : { newestPublishedAt: new Date(newest) }),
    ...(eligible.length < matching.length ? { recencyFiltered: true } : {}),
    ...(coverageUnknown ? { coverageUnknown: true } : {}),
    continuation: { scope, snapshot, seen: [...seen],
      ...(cutoff !== undefined && Number.isFinite(cutoff) ? { cutoff } : {}),
      ...(coverageUnknown ? { coverageUnknown: true } : {}) },
  };
};

/** Validators describe drained feeds only. Old binaries replay pending cursors safely. */
export const advanceRssFeedCursor = (
  feed: RssReadFeedResult, feedUrl: string, deferredIds: ReadonlySet<string> = new Set(),
  cutoff?: number, retainDrained = false,
): RssReadFeedOptions => {
  if (!feed.truncated && deferredIds.size === 0 && !retainDrained) {
    return { etag: feed.etag, lastModified: feed.lastModified,
      ...(feed.coverageUnknown === true ? { coverageUnknown: true } : {}) };
  }
  if (feed.continuation === undefined) {
    // A legacy/custom client cannot skip consumed entries: never commit its validator.
    return { coverageUnknown: true };
  }
  const seen = new Set(feed.continuation.seen);
  for (const item of feed.items) {
    const normalized = normalizeItem(item, 0, feedUrl)[0];
    if (normalized === undefined || !deferredIds.has(normalized.externalId)) {
      seen.add(rssContinuationItemKey(item, feedUrl));
    }
  }
  if (seen.size > maximumRssSeenItems) {
    throw new Error('RSS continuation exceeds the bounded identity limit; narrow the feed or recovery window.');
  }
  return { continuation: { ...feed.continuation, seen: [...seen],
    ...(cutoff === undefined ? {} : { cutoff }) } };
};

export const rssFullDocumentCutoff = (
  feeds: readonly RssReadFeedResult[], maxItemAgeHours: number | undefined,
): number | undefined => {
  if (maxItemAgeHours === undefined) return undefined;
  const bounds = feeds.flatMap(feed => [
    ...(feed.newestPublishedAt === undefined ? [] : [feed.newestPublishedAt.getTime() - maxItemAgeHours * 3_600_000]),
    ...(feed.continuation?.cutoff === undefined ? [] : [feed.continuation.cutoff]),
  ]);
  return bounds.length === 0 ? undefined : bounds.reduce((left, right) => Math.max(left, right));
};
