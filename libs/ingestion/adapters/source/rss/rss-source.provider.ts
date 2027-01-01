import { redactSensitiveText } from "@social-monitor/shared-kernel";

import type {
  ProviderFailure,
  SourceCapabilityProfile,
  SourceProviderPort,
  SourceProviderScanContext,
  SourceProviderScanPlan,
  SourceProviderScanResult,
  SourceProviderValidationResult,
  SourceQuery,
} from "../../../ports";
import { validateFeedUrl } from "./feed-url-policy";
import { captureRssFeedDiagnostics, rssFeedDiagnostics } from "./rss-feed-diagnostics";
import { advanceRssFeedCursor, maximumRssFeeds, rssFullDocumentCutoff } from './rss-feed-continuation';
import {
  decodeCursor,
  decodeMultiFeedCursor,
  encodeCursor,
  encodeMultiFeedCursor,
  readFeedUrls,
  readOptionalPositiveInteger,
  readPositiveInteger,
  type RssFeedRead,
} from "./rss-cursor-and-config";
import type {
  RssClientPort,
  RssReadFeedOptions,
  RssReadFeedResult,
} from "./rss-client.port";
import {
  normalizeItem,
  rssWarnings,
  rssHistoricalRejectionWarnings,
  rssRecencyWarnings,
} from './rss-source-item-mapping';
import { RssEntityEvidenceError } from "./rss-xml-entity-evidence";
import {
  feedUrlsForTargetWindow,
  filterItemsForWindow,
  filterSourcedItemsByRelativeAge,
  readTargetPublishedWindow,
  type SourcedRssFeedItem,
} from "./rss-source-window";
type RssFeedReadResult =
  | {
      readonly ok: true;
      readonly read: RssFeedRead;
    }
  | {
      readonly ok: false;
      readonly feedUrl: string;
      readonly error: unknown;
    };

const capabilityProfile: SourceCapabilityProfile = {
  providerKey: "rss",
  displayName: "RSS/Atom",
  version: 1,
  productionSafe: true,
  supportedContentUnits: ["post", "link"],
  supportedQueryModes: ["url"],
  cursorModel: "etag_last_modified",
  stableIdentity: ["guid", "canonicalUrl", "contentHash"],
  quotaModel: "per_source_binding",
  limitations: [
    "Uses SSRF-checked HTTP feed polling with ETag and Last-Modified cursor metadata. Publisher policy and retry budget still apply.",
  ],
};

export class RssSourceProvider implements SourceProviderPort {
  constructor(private readonly client: RssClientPort) {}

  key(): string {
    return capabilityProfile.providerKey;
  }

  capabilityProfile(): SourceCapabilityProfile {
    return capabilityProfile;
  }

  validateBinding(query: SourceQuery): SourceProviderValidationResult {
    if (!capabilityProfile.supportedQueryModes.includes(query.mode)) {
      return { ok: false, reason: `Unsupported query mode: ${query.mode}` };
    }

    const feedUrl = validateFeedUrl(query.query);

    return feedUrl.ok ? { ok: true } : { ok: false, reason: feedUrl.reason };
  }

  planScan(
    query: SourceQuery,
    context: SourceProviderScanContext,
  ): SourceProviderScanPlan {
    return {
      query,
      maxItems: readPositiveInteger(context.config?.maxItems, 30, 1, 100),
    };
  }

  async scan(
    plan: SourceProviderScanPlan,
    context: SourceProviderScanContext,
  ): Promise<SourceProviderScanResult> {
    context.signal?.throwIfAborted();
    const validation = this.validateBinding(plan.query);

    if (!validation.ok) {
      throw new Error(validation.reason);
    }

    const maxItemAgeHours = readOptionalPositiveInteger(
      context.config?.maxItemAgeHours,
      24 * 31,
    );
    const targetWindow = readTargetPublishedWindow(context.config);
    const feedUrls = feedUrlsForTargetWindow(
      readFeedUrls(plan.query.query, context.config),
      targetWindow,
    );

    if (feedUrls.length > maximumRssFeeds) {
      throw new Error('Feed URL count exceeds the bounded RSS limit of ' + maximumRssFeeds);
    }

    if (feedUrls.length === 1) {
      const feedUrl = feedUrls[0] ?? plan.query.query;
      let feed: RssReadFeedResult;
      try {
        feed = await this.client.readFeed(
          feedUrl,
          plan.maxItems,
          { ...decodeCursor(plan.cursor), maxItemAgeHours, signal: context.signal, ...(targetWindow === undefined ? {} : { targetPublishedWindow: targetWindow }) },
        );
      } catch (error) {
        context.signal?.throwIfAborted();
        if (targetWindow === undefined || !(error instanceof RssEntityEvidenceError)) throw error;
        return { items: [], nextCursor: plan.cursor, collection: { complete: false, backfillPending: false },
          rssFeedDiagnostics: captureRssFeedDiagnostics(() => rssFeedDiagnostics({ feeds: [], failedFeeds: 1, entityWarnings: 1 })),
          warnings: ["RSS XML entity references could not be safely resolved; historical acquisition is incomplete."] };
      }
      context.signal?.throwIfAborted();
      const filteredItems = filterItemsForWindow(
        feed.items,
        maxItemAgeHours,
        targetWindow,
      );

      const historicalWarnings = rssHistoricalRejectionWarnings(feed.rejectedEntries,
        filteredItems.map((item) => ({ item, feedUrl })), targetWindow !== undefined);
      const normalizationWarnings = rssWarnings(feed.items.map((item) => ({ item, feedUrl })));
      const recencyWarnings = rssPageRecencyWarnings(
        feed, filteredItems, targetWindow === undefined ? maxItemAgeHours : undefined,
      );
      const next = advanceRssFeedCursor(feed, feedUrl);
      return {
        ...rssCollectionState([{ feedUrl, feed }], [next]),
        rssFeedDiagnostics: captureRssFeedDiagnostics(() => rssFeedDiagnostics({ feeds: [feed], failedFeeds: 0,
          limitWarnings: feed.truncated ? 1 : 0,
          historicalWarnings: historicalWarnings.length,
          normalizationWarnings: normalizationWarnings.length,
          recencyWarnings: recencyWarnings.length })),
        items: filteredItems.flatMap((item, index) =>
          normalizeItem(item, index, feedUrl),
        ),
        nextCursor: encodeCursor(next, plan.cursor),
        warnings: [
          ...(feed.truncated ? [rssLimitWarning(targetWindow !== undefined)] : []),
          ...(feed.coverageUnknown === true ? [rssCoverageWarning] : []),
          ...historicalWarnings,
          ...normalizationWarnings,
          ...recencyWarnings,
        ],
      };
    }

    const feedCursor = decodeMultiFeedCursor(plan.cursor);
    const perFeedLimit =
      targetWindow === undefined
        ? Math.max(1, Math.ceil(plan.maxItems / feedUrls.length))
        : plan.maxItems;
    const feedResults = await Promise.all(
      feedUrls.map((feedUrl) =>
        readFeedSafely(
          this.client,
          feedUrl,
          perFeedLimit,
          { ...feedCursor.get(feedUrl), maxItemAgeHours, signal: context.signal, ...(targetWindow === undefined ? {} : { targetPublishedWindow: targetWindow }) },
        ),
      ),
    );
    context.signal?.throwIfAborted();
    const feeds = feedResults.flatMap((result) =>
      result.ok ? [result.read] : [],
    );
    const feedReadWarnings = feedResults.flatMap((result) =>
      result.ok ? [] : [formatFeedReadWarning(result.feedUrl, result.error)],
    );

    if (feeds.length === 0) {
      throw new Error(feedReadWarnings.join("; "));
    }

    const sourcedItems = feeds.flatMap(({ feedUrl, feed }) =>
      feed.items.map((item, index): SourcedRssFeedItem => ({
        feedUrl,
        item,
        index,
      })),
    );
    const cutoff = targetWindow === undefined
      ? rssFullDocumentCutoff(feeds.map(({ feed }) => feed), maxItemAgeHours) : undefined;
    const filteredSourcedItems = filterSourcedItemsByRelativeAge(
      sourcedItems,
      maxItemAgeHours,
      targetWindow,
    ).filter(({ item }) => cutoff === undefined || item.publishedAt === undefined || item.publishedAt.getTime() >= cutoff);
    const allItems = sourcedItems.map(({ item }) => item);
    const filteredItems = filteredSourcedItems.map(({ item }) => item);

    const normalizedItems = filteredSourcedItems
        .flatMap(({ item, index, feedUrl }) =>
          normalizeItem(item, index, feedUrl),
        )
        .sort(
          (left, right) =>
            right.publishedAt.getTime() - left.publishedAt.getTime(),
        );

    const selectedItems = normalizedItems.slice(0, plan.maxItems);
    const deferred = normalizedItems.slice(plan.maxItems);
    const pending = feeds.some(({ feed }) => feed.truncated) || deferred.length > 0;
    const nextFeeds = feeds.map(({ feedUrl, feed }) => ({
      feedUrl,
      feed: advanceRssFeedCursor(feed, feedUrl,
        new Set(deferred.filter(item => item.metadata.feedUrl === feedUrl).map(item => item.externalId)), cutoff,
        pending && feed.etag === undefined && feed.lastModified === undefined),
    }));
    const limitWarnings = feeds.some(({ feed }) => feed.truncated) || normalizedItems.length > plan.maxItems ? 1 : 0;
    const historicalWarnings = rssHistoricalRejectionWarnings(
      feeds.reduce((count, { feed }) => count + (feed.rejectedEntries ?? 0), 0),
      filteredSourcedItems, targetWindow !== undefined,
    );
    const normalizationWarnings = rssWarnings(sourcedItems);
    const recencyWarnings = [...rssRecencyWarnings(
      allItems, filteredItems, targetWindow === undefined ? maxItemAgeHours : undefined,
    )];
    if (recencyWarnings.length === 0 && targetWindow === undefined && maxItemAgeHours !== undefined &&
        feeds.some(({ feed }) => feed.recencyFiltered)) {
      recencyWarnings.push(...rssPageRecencyWarnings({ items: [], recencyFiltered: true }, [], maxItemAgeHours));
    }
    return {
      ...rssCollectionState(feeds, nextFeeds.map(({ feed }) => feed), feedReadWarnings.length),
      rssFeedDiagnostics: captureRssFeedDiagnostics(() => rssFeedDiagnostics({
        feeds: feeds.map(({ feed }) => feed), failedFeeds: feedReadWarnings.length,
        limitWarnings, historicalWarnings: historicalWarnings.length,
        entityWarnings: feedResults.filter((result) => !result.ok && result.error instanceof RssEntityEvidenceError).length,
        normalizationWarnings: normalizationWarnings.length,
        recencyWarnings: recencyWarnings.length,
      })),
      items: selectedItems,
      nextCursor: encodeMultiFeedCursor(nextFeeds, plan.cursor, feedUrls),
      warnings: [
        ...(limitWarnings ? [rssLimitWarning(targetWindow !== undefined)] : []),
        ...(feeds.some(({ feed }) => feed.coverageUnknown === true) ? [rssCoverageWarning] : []),
        ...historicalWarnings,
        ...feedReadWarnings,
        ...normalizationWarnings,
        ...recencyWarnings,
      ],
    };
  }

  classifyError(error: unknown): ProviderFailure {
    const rawMessage =
      error instanceof Error ? error.message : "Unknown RSS provider error";
    const lowerMessage = rawMessage.toLowerCase();
    const message = redactSensitiveText(rawMessage);

    if (rawMessage.includes("429") || lowerMessage.includes("rate limit")) {
      return {
        kind: "rate_limited",
        retryable: true,
        message,
      };
    }

    const invalidQuery = rawMessage.includes("Feed URL") || rawMessage.startsWith('RSS continuation exceeds');
    return {
      kind: invalidQuery ? "invalid_query" : "unavailable",
      retryable: !invalidQuery,
      message,
    };
  }
}

const rssLimitWarning = (historical: boolean): string => historical
  ? "RSS recovery window exceeds maxItems; acquisition is incomplete."
  : "RSS response exceeds the item limit; coverage is unknown.";

const readFeedSafely = async (
  client: RssClientPort,
  feedUrl: string,
  limit: number,
  options: RssReadFeedOptions | undefined,
): Promise<RssFeedReadResult> => {
  try {
    options?.signal?.throwIfAborted();
    const feed = await client.readFeed(feedUrl, limit, options);
    options?.signal?.throwIfAborted();
    return { ok: true, read: { feedUrl, feed } };
  } catch (error) {
    return {
      ok: false,
      feedUrl,
      error,
    };
  }
};

const formatFeedReadWarning = (feedUrl: string, error: unknown): string => {
  const message =
    error instanceof Error ? error.message : "Unknown RSS feed read failure";

  return `RSS feed ${redactSensitiveText(feedUrl)} could not be read: ${redactSensitiveText(message)}`;
};


const rssCoverageWarning = 'RSS coverage is unknown after changed or skipped entries.';

const rssCollectionState = (
  feeds: readonly RssFeedRead[], cursors: readonly RssReadFeedOptions[], failedFeeds = 0,
): Pick<SourceProviderScanResult, 'collection'> => {
  const backfillPending = cursors.some(cursor => cursor.continuation !== undefined);
  const incomplete = backfillPending || failedFeeds > 0 || cursors.some(cursor => cursor.coverageUnknown) ||
    feeds.some(({ feed, feedUrl }) => feed.truncated || feed.coverageUnknown ||
      (feed.rejectedEntries ?? 0) > 0 || feed.items.some(item => normalizeItem(item, 0, feedUrl).length === 0));
  return incomplete ? { collection: { complete: false, backfillPending } } : {};
};

const rssPageRecencyWarnings = (
  feed: RssReadFeedResult, filteredItems: RssReadFeedResult['items'], maxItemAgeHours?: number,
): string[] => {
  const warnings = [...rssRecencyWarnings(feed.items, filteredItems, maxItemAgeHours)];
  if (warnings.length === 0 && feed.recencyFiltered && maxItemAgeHours !== undefined) {
    warnings.push('Some RSS items were older than maxItemAgeHours=' + maxItemAgeHours + '; they were skipped.');
  }
  return warnings;
};
