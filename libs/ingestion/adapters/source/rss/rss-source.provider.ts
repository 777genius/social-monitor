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

    if (feedUrls.length === 1) {
      const feedUrl = feedUrls[0] ?? plan.query.query;
      let feed: RssReadFeedResult;
      try {
        feed = await this.client.readFeed(
          feedUrl,
          plan.maxItems,
          { ...decodeCursor(plan.cursor), ...(targetWindow === undefined ? {} : { targetPublishedWindow: targetWindow }) },
        );
      } catch (error) {
        if (targetWindow === undefined || !(error instanceof RssEntityEvidenceError)) throw error;
        return { items: [], nextCursor: plan.cursor,
          rssFeedDiagnostics: captureRssFeedDiagnostics(() => rssFeedDiagnostics({ feeds: [], failedFeeds: 1, entityWarnings: 1 })),
          warnings: ["RSS XML entity references could not be safely resolved; historical acquisition is incomplete."] };
      }
      const filteredItems = filterItemsForWindow(
        feed.items,
        maxItemAgeHours,
        targetWindow,
      );

      const historicalWarnings = rssHistoricalRejectionWarnings(feed.rejectedEntries,
        filteredItems.map((item) => ({ item, feedUrl })), targetWindow !== undefined);
      const normalizationWarnings = rssWarnings(feed.items.map((item) => ({ item, feedUrl })));
      const recencyWarnings = rssRecencyWarnings(
        feed.items, filteredItems, targetWindow === undefined ? maxItemAgeHours : undefined,
      );
      return {
        rssFeedDiagnostics: captureRssFeedDiagnostics(() => rssFeedDiagnostics({ feeds: [feed], failedFeeds: 0,
          limitWarnings: feed.truncated ? 1 : 0,
          historicalWarnings: historicalWarnings.length,
          normalizationWarnings: normalizationWarnings.length,
          recencyWarnings: recencyWarnings.length })),
        items: filteredItems.flatMap((item, index) =>
          normalizeItem(item, index, feedUrl),
        ),
        nextCursor: encodeCursor(feed, plan.cursor),
        warnings: [
          ...(feed.truncated ? [rssLimitWarning(targetWindow !== undefined)] : []),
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
          { ...feedCursor.get(feedUrl), ...(targetWindow === undefined ? {} : { targetPublishedWindow: targetWindow }) },
        ),
      ),
    );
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
    const filteredSourcedItems = filterSourcedItemsByRelativeAge(
      sourcedItems,
      maxItemAgeHours,
      targetWindow,
    );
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

    const limitWarnings = feeds.some(({ feed }) => feed.truncated) || normalizedItems.length > plan.maxItems ? 1 : 0;
    const historicalWarnings = rssHistoricalRejectionWarnings(
      feeds.reduce((count, { feed }) => count + (feed.rejectedEntries ?? 0), 0),
      filteredSourcedItems, targetWindow !== undefined,
    );
    const normalizationWarnings = rssWarnings(sourcedItems);
    const recencyWarnings = rssRecencyWarnings(
      allItems, filteredItems, targetWindow === undefined ? maxItemAgeHours : undefined,
    );
    return {
      rssFeedDiagnostics: captureRssFeedDiagnostics(() => rssFeedDiagnostics({
        feeds: feeds.map(({ feed }) => feed), failedFeeds: feedReadWarnings.length,
        limitWarnings, historicalWarnings: historicalWarnings.length,
        entityWarnings: feedResults.filter((result) => !result.ok && result.error instanceof RssEntityEvidenceError).length,
        normalizationWarnings: normalizationWarnings.length,
        recencyWarnings: recencyWarnings.length,
      })),
      items: normalizedItems.slice(0, plan.maxItems),
      nextCursor: encodeMultiFeedCursor(feeds, plan.cursor),
      warnings: [
        ...(limitWarnings ? [rssLimitWarning(targetWindow !== undefined)] : []),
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

    return {
      kind: rawMessage.includes("Feed URL") ? "invalid_query" : "unavailable",
      retryable: !rawMessage.includes("Feed URL"),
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
    return {
      ok: true,
      read: {
        feedUrl,
        feed: await client.readFeed(feedUrl, limit, options),
      },
    };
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

