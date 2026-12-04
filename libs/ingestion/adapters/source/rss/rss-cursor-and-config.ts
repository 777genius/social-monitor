import type { SourceProviderScanContext } from "../../../ports";
import { validateFeedUrl } from "./feed-url-policy";
import type { RssReadFeedOptions, RssReadFeedResult } from "./rss-client.port";
import { maximumRssCursorBytes, maximumRssFeeds, readRssContinuation } from './rss-feed-continuation';

export type RssFeedRead = {
  readonly feedUrl: string;
  readonly feed: RssReadFeedResult;
};
type CursorState = Pick<RssReadFeedOptions, 'etag' | 'lastModified' | 'continuation' | 'coverageUnknown'>;

const cursorRecord = (value: unknown): CursorState => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  const record = value as Readonly<Record<string, unknown>>;
  const continuation = readRssContinuation(record.continuation);
  if (record.continuation !== undefined) {
    // Never retain a validator from an unfinished or malformed continuation.
    return continuation === undefined ? { coverageUnknown: true } : { continuation };
  }
  const validator = (candidate: unknown): string | undefined =>
    typeof candidate === 'string' && candidate.length <= 8192 ? candidate : undefined;
  return {
    etag: validator(record.etag),
    lastModified: validator(record.lastModified),
    ...(record.coverageUnknown === true ? { coverageUnknown: true } : {}),
  };
};

const parseCursor = (cursor: string | undefined): Readonly<Record<string, unknown>> => {
  if (cursor === undefined || Buffer.byteLength(cursor, 'utf8') > maximumRssCursorBytes) return {};
  try {
    const value: unknown = JSON.parse(cursor);
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? value as Readonly<Record<string, unknown>> : {};
  } catch { return {}; }
};

const stringifyCursor = (value: unknown): string => {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw new Error('RSS continuation cannot be serialized.');
  if (Buffer.byteLength(serialized, 'utf8') > maximumRssCursorBytes) {
    throw new Error('RSS continuation exceeds the bounded cursor size; narrow the feed or recovery window.');
  }
  return serialized;
};

export const decodeCursor = (cursor: string | undefined): CursorState => cursorRecord(parseCursor(cursor));

export const encodeCursor = (feed: CursorState, previousCursor: string | undefined): string | undefined => {
  const next = cursorRecord(feed);
  if (next.continuation !== undefined || next.coverageUnknown === true ||
      next.etag !== undefined || next.lastModified !== undefined) return stringifyCursor(next);
  // An absent nextCursor means "keep the previous cursor" to the scan coordinator.
  return decodeCursor(previousCursor).continuation === undefined ? previousCursor : '{}';
};

export const decodeMultiFeedCursor = (cursor: string | undefined): ReadonlyMap<string, CursorState> => {
  const feeds = parseCursor(cursor).feeds;
  if (feeds === null || typeof feeds !== 'object' || Array.isArray(feeds) ||
      Object.keys(feeds).length > maximumRssFeeds) return new Map();
  return new Map(Object.entries(feeds).map(([url, value]) => [url, cursorRecord(value)]));
};

export const encodeMultiFeedCursor = (
  feeds: readonly { readonly feedUrl: string; readonly feed: CursorState }[],
  previousCursor: string | undefined,
  configuredFeedUrls: readonly string[],
): string | undefined => {
  const configured = new Set(configuredFeedUrls);
  // Retain a failed configured feed's checkpoint, but never accumulate retired feeds.
  const next = new Map([...decodeMultiFeedCursor(previousCursor)]
    .filter(([feedUrl]) => configured.has(feedUrl)));
  for (const { feedUrl, feed } of feeds) {
    if (configured.has(feedUrl)) next.set(feedUrl, cursorRecord(feed));
  }
  return stringifyCursor({ feeds: Object.fromEntries(next) });
};

export const readFeedUrls = (
  primaryFeedUrl: string,
  config: SourceProviderScanContext["config"] | undefined,
): readonly string[] => {
  const feedUrls = compactUnique([
    primaryFeedUrl,
    ...readStringArray(config?.feedUrls),
    ...readStringArray(config?.extraFeedUrls),
  ]);

  for (const feedUrl of feedUrls) {
    const validation = validateFeedUrl(feedUrl);

    if (!validation.ok) {
      throw new Error(validation.reason);
    }
  }

  return feedUrls;
};

const readStringArray = (value: unknown): readonly string[] =>
  Array.isArray(value)
    ? value.flatMap((item) =>
        typeof item === "string" && item.trim().length > 0 ? [item.trim()] : [],
      )
    : [];

const compactUnique = (values: readonly string[]): readonly string[] => [
  ...new Set(values),
];

export const readPositiveInteger = (
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number => {
  if (value === undefined) {
    return fallback;
  }

  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new Error(
      `RSS source config integer must be between ${min} and ${max}`,
    );
  }

  return value;
};

export const readOptionalPositiveInteger = (
  value: unknown,
  max: number,
): number | undefined => {
  if (value === undefined) {
    return undefined;
  }

  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > max
  ) {
    throw new Error(`RSS source config integer must be between 1 and ${max}`);
  }

  return value;
};
