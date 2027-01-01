import type { Clock } from '@social-monitor/shared-kernel';
import type {
  FetchedConversationUnit,
  FetchedSourceItem,
  SourceProviderScanPlan,
  SourceProviderScanResult,
} from '../../../ports';
import type {
  HackerNewsClientPort,
  HackerNewsSearchOptions,
  HackerNewsStory,
} from './hacker-news-client.port';
import {
  commentExpansionForHackerNewsPass,
  normalizeHackerNewsCommentSearchPass,
  normalizeHackerNewsStoriesWithOptionalComments,
} from './hacker-news-comment-enrichment';
import { hackerNewsRecencyWarnings, hackerNewsWarnings } from './hacker-news-item-normalizer';
import { createHistoricalDeadline, runBeforeDeadline } from './hacker-news-historical-search';
import {
  compactUnique,
  formatHackerNewsScanPassWarning,
  sourceKeyForPass,
  type HackerNewsScanPass,
} from './hacker-news-scan-pass-support';
import {
  filterItemsByMaxAge,
  filterStoriesByRequiredKeywords,
  filterStoriesByRequiredStoryKeywords,
  historicalListingSearchQuery,
  isTargetPublishedSearchOptions,
} from './hacker-news-source-window';

/** Multi-lane retrieval and immutable root/comment projection for HN scans. */
export async function collectHackerNewsScanPasses(client: HackerNewsClientPort, clock: Clock, params: {
  readonly plan: SourceProviderScanPlan;
  readonly passes: readonly HackerNewsScanPass[];
  readonly maxItemAgeHours: number | undefined;
  readonly searchOptions: HackerNewsSearchOptions | undefined;
  readonly recencyFilterHours: number | undefined;
  readonly fallbackIncludeComments: boolean;
  readonly fallbackMaxCommentedStories: number | undefined;
  readonly fallbackMaxCommentsPerPost: number | undefined;
  readonly fallbackCommentDepth: number;
  readonly targetWindow: { readonly startInclusive: Date; readonly endExclusive: Date } | undefined;
  readonly signal?: AbortSignal;
}): Promise<SourceProviderScanResult> {
  const perPassFallbackLimit = Math.max(
    1,
    Math.ceil(params.plan.maxItems / params.passes.length),
  );
  const itemsByExternalId = new Map<string, FetchedSourceItem>();
  const conversationUnitsByProviderUnitId = new Map<
    string,
    FetchedConversationUnit
  >();
  const rootStoriesById = new Map<number, HackerNewsStory | null>();
  const warnings: string[] = [];
  let failedPasses = 0;
  let targetPassTruncated = false;
  let providerTruncated = false;
  const onIncomplete = () => { providerTruncated = true; };
  let firstFailure: unknown;
  const scanTime = clock.now().getTime();
  const openWindow = params.targetWindow !== undefined &&
    params.targetWindow.startInclusive.getTime() <= scanTime &&
    scanTime < params.targetWindow.endExclusive.getTime();
  const historicalWindow = params.targetWindow !== undefined && !openWindow;
  const parentDeadline = params.searchOptions?.deadline === undefined ? params.signal :
    params.signal === undefined ? params.searchOptions.deadline : AbortSignal.any([params.searchOptions.deadline, params.signal]);
  const deadlineScope = historicalWindow ? createHistoricalDeadline(parentDeadline) : undefined;
  const drainOnAbort = !historicalWindow && params.signal !== undefined;
  // A live day uses bounded normal search and listings. Complete historical
  // searches share one deadline for the entire scan.
  const liveOptions = parentDeadline === undefined ? params.searchOptions : { ...params.searchOptions, deadline: parentDeadline };
  const searchOptions = openWindow ? { ...liveOptions, requireComplete: false, onIncomplete } :
    !historicalWindow ? liveOptions : {
      ...params.searchOptions,
      deadline: deadlineScope!.signal,
    };

  try {
    for (const pass of params.passes) {
      params.signal?.throwIfAborted();
      if (searchOptions?.deadline?.aborted) {
        throw new Error('Hacker News historical scan incomplete: duration budget exhausted');
      }
      const limit = pass.maxItems ?? perPassFallbackLimit;
      let stories: readonly HackerNewsStory[];

      try {
        if (
          pass.mode === "listing" &&
          historicalWindow && isTargetPublishedSearchOptions(searchOptions)
        ) {
          stories = await runBeforeDeadline(() => client.searchStories(
            historicalListingSearchQuery(pass, params.plan.query.query),
            limit,
            searchOptions,
          ), searchOptions?.deadline, drainOnAbort);
        } else if (pass.mode === "listing") {
          stories = await runBeforeDeadline(() => client.listStories(
            pass.listing, limit, openWindow ? onIncomplete : undefined, searchOptions?.deadline,
          ), searchOptions?.deadline, drainOnAbort);
        } else if (pass.target === "comment") {
          stories = await runBeforeDeadline(() => client.searchComments(
            pass.query,
            limit,
            searchOptions,
          ), searchOptions?.deadline, drainOnAbort);
        } else {
          stories = await runBeforeDeadline(() => client.searchStories(
            pass.query,
            limit,
            searchOptions,
          ), searchOptions?.deadline, drainOnAbort);
        }
      } catch (error) {
        params.signal?.throwIfAborted();
        firstFailure ??= error;
        failedPasses += 1;
        warnings.push(formatHackerNewsScanPassWarning(pass, error));
        continue;
      }

      const filteredStories = filterStoriesByRequiredStoryKeywords(
        filterStoriesByRequiredKeywords(stories, pass.requiredKeywords),
        pass.requiredStoryKeywords,
      );
      if (params.targetWindow !== undefined && filteredStories.length > limit) {
        targetPassTruncated = true;
        warnings.push(`Hacker News ${historicalWindow ? "historical" : "target-window"} pass incomplete: maxItems exceeded (${sourceKeyForPass(pass)})`);
      }
      const sourceKey = sourceKeyForPass(pass);
      const searchQuery = pass.mode === "search" ? pass.query : undefined;

      if (pass.mode === "search" && pass.target === "comment") {
        const normalized = await runBeforeDeadline(() => normalizeHackerNewsCommentSearchPass({
          client: client,
          rootStoriesById,
          comments: filteredStories,
          sourceKey,
          searchQuery,
          targetWindow: params.targetWindow,
          deadline: searchOptions?.deadline,
          drainOnAbort,
        }), searchOptions?.deadline, drainOnAbort);

        for (const item of normalized.items) {
          if (!itemsByExternalId.has(item.externalId)) {
            itemsByExternalId.set(item.externalId, item);
          }
        }

        for (const unit of normalized.conversationUnits) {
          if (!conversationUnitsByProviderUnitId.has(unit.providerUnitId)) {
            conversationUnitsByProviderUnitId.set(unit.providerUnitId, unit);
          }
        }

        warnings.push(...normalized.warnings);
        warnings.push(...hackerNewsWarnings(filteredStories));
        continue;
      }

      const expansion = commentExpansionForHackerNewsPass({
        pass,
        fallbackIncludeComments: params.fallbackIncludeComments,
        fallbackMaxCommentedStories: params.fallbackMaxCommentedStories,
        fallbackMaxCommentsPerPost: params.fallbackMaxCommentsPerPost,
        fallbackCommentDepth: params.fallbackCommentDepth,
      });
      const normalized = await runBeforeDeadline(() => normalizeHackerNewsStoriesWithOptionalComments({
        client: client,
        stories: filteredStories,
        sourceKey,
        searchQuery,
        includeComments: expansion !== undefined,
        maxCommentedStories: expansion?.maxCommentedStories,
        maxCommentsPerPost: expansion?.maxCommentsPerPost,
        commentDepth: expansion?.commentDepth ?? params.fallbackCommentDepth,
        targetWindow: params.targetWindow,
        deadline: searchOptions?.deadline,
        drainOnAbort,
      }), searchOptions?.deadline, drainOnAbort);

      for (const item of normalized.items) {
        if (!itemsByExternalId.has(item.externalId)) {
          itemsByExternalId.set(item.externalId, item);
        }
      }

      for (const unit of normalized.conversationUnits) {
        if (!conversationUnitsByProviderUnitId.has(unit.providerUnitId)) {
          conversationUnitsByProviderUnitId.set(unit.providerUnitId, unit);
        }
      }

      warnings.push(...normalized.warnings);
      warnings.push(...hackerNewsWarnings(filteredStories));
    }

    params.signal?.throwIfAborted();
    if (searchOptions?.deadline?.aborted) {
      throw new Error('Hacker News historical scan incomplete: duration budget exhausted');
    }

    // A missing historical lane must not be recorded as a complete backfill.
    if (firstFailure !== undefined &&
        (historicalWindow || failedPasses === params.passes.length)) {
      throw firstFailure;
    }

    const sortedItems = [...itemsByExternalId.values()].sort(
      (left, right) => right.publishedAt.getTime() - left.publishedAt.getTime(),
    );
    const filteredItems = filterItemsByMaxAge(
      sortedItems,
      params.recencyFilterHours,
      clock.now(),
    );
    const returnedRootExternalIds = new Set(
      filteredItems
        .slice(0, params.plan.maxItems)
        .map((item) => item.externalId),
    );
    const targetOverflow = params.targetWindow !== undefined &&
      (targetPassTruncated || filteredItems.length > params.plan.maxItems);
    if (targetOverflow) {
      warnings.push(`Hacker News ${historicalWindow ? "historical" : "target-window"} scan incomplete: maxItems exceeded`);
    }

    if (providerTruncated) {
      warnings.push("Hacker News target-window scan incomplete: provider results truncated");
    }

    return {
      items: filteredItems.slice(0, params.plan.maxItems),
      ...(targetOverflow || providerTruncated || failedPasses > 0 ? { collection: { complete: false, backfillPending: true } } : {}),
      conversationUnits: [...conversationUnitsByProviderUnitId.values()].filter(
        (unit) => returnedRootExternalIds.has(unit.rootExternalId),
      ),
      warnings: compactUnique([
        ...warnings,
        ...hackerNewsRecencyWarnings(
          sortedItems,
          filteredItems,
          params.recencyFilterHours,
        ),
      ]),
    };
  } finally {
    deadlineScope?.dispose();
  }
}
