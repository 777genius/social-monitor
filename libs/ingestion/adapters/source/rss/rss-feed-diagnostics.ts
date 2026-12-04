import type { RssFeedDiagnostics } from "../../../ports";
import type { RssReadFeedResult } from "./rss-client.port";

/** Values describe observations in this scan, not upstream completeness. */
export const rssFeedDiagnostics = (params: {
  readonly feeds: readonly RssReadFeedResult[];
  readonly failedFeeds: number;
  readonly limitWarnings?: number;
  readonly normalizationWarnings?: number;
  readonly historicalWarnings?: number;
  readonly recencyWarnings?: number;
  readonly entityWarnings?: number;
}): RssFeedDiagnostics => ({
  requestedFeeds: params.feeds.length + params.failedFeeds,
  failedFeeds: params.failedFeeds,
  notModifiedFeeds: params.feeds.filter((feed) => feed.notModified === true).length,
  emptyFeeds: params.feeds.filter((feed) => !feed.notModified && feed.items.length === 0).length,
  feedsWithItems: params.feeds.filter((feed) => !feed.notModified && feed.items.length > 0).length,
  truncatedFeeds: params.feeds.filter((feed) => feed.truncated === true).length,
  rejectedEntries: params.feeds.reduce((total, feed) => total + (feed.rejectedEntries ?? 0), 0),
  limitWarnings: params.limitWarnings ?? 0,
  normalizationWarnings: params.normalizationWarnings ?? 0,
  historicalWarnings: params.historicalWarnings ?? 0,
  recencyWarnings: params.recencyWarnings ?? 0,
  entityWarnings: params.entityWarnings ?? 0,
});

/** Diagnostics never change acquisition success if optional observation fails. */
export const captureRssFeedDiagnostics = (
  collect: () => RssFeedDiagnostics,
): RssFeedDiagnostics => {
  try {
    return collect();
  } catch {
    return { observationFailed: 1 };
  }
};
