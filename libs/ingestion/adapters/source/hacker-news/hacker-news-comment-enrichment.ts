import { redactSensitiveText } from "@social-monitor/shared-kernel";

import type {
  FetchedConversationUnit,
  FetchedSourceItem,
} from "../../../ports";
import type {
  HackerNewsClientPort,
  HackerNewsStory,
} from "./hacker-news-client.port";
import {
  normalizeHackerNewsCommentConversationUnit,
  normalizeHackerNewsStory,
} from "./hacker-news-item-normalizer";
import type { HackerNewsScanPass } from "./hacker-news-scan-pass-support";
import { runBeforeDeadline } from './hacker-news-historical-search';

export type HackerNewsCommentExpansion = {
  readonly maxCommentedStories: number | undefined;
  readonly maxCommentsPerPost: number | undefined;
  readonly commentDepth: number;
};

export type NormalizedHackerNewsStoriesResult = {
  readonly items: readonly FetchedSourceItem[];
  readonly conversationUnits: readonly FetchedConversationUnit[];
  readonly warnings: readonly string[];
};

type TargetWindow = { readonly startInclusive: Date; readonly endExclusive: Date };
const maxCommentParentHops = 32;

const commentInWindow = (comment: HackerNewsStory, window: TargetWindow): boolean =>
  comment.time !== undefined &&
  comment.time * 1000 >= window.startInclusive.getTime() &&
  comment.time * 1000 < window.endExclusive.getTime();

export const commentExpansionForHackerNewsPass = (params: {
  readonly pass: HackerNewsScanPass;
  readonly fallbackIncludeComments: boolean;
  readonly fallbackMaxCommentedStories: number | undefined;
  readonly fallbackMaxCommentsPerPost: number | undefined;
  readonly fallbackCommentDepth: number;
}): HackerNewsCommentExpansion | undefined => {
  const includeComments =
    params.pass.includeComments ?? params.fallbackIncludeComments;

  if (!includeComments) {
    return undefined;
  }

  return {
    maxCommentedStories:
      params.pass.maxCommentedStories ?? params.fallbackMaxCommentedStories,
    maxCommentsPerPost:
      params.pass.maxCommentsPerPost ?? params.fallbackMaxCommentsPerPost,
    commentDepth: params.pass.commentDepth ?? params.fallbackCommentDepth,
  };
};

export const normalizeHackerNewsStoriesWithOptionalComments = async (params: {
  readonly client: HackerNewsClientPort;
  readonly stories: readonly HackerNewsStory[];
  readonly sourceKey: string;
  readonly searchQuery: string | undefined;
  readonly includeComments: boolean;
  readonly maxCommentedStories: number | undefined;
  readonly maxCommentsPerPost: number | undefined;
  readonly commentDepth: number;
  readonly targetWindow?: TargetWindow;
  readonly deadline?: AbortSignal;
  readonly drainOnAbort?: boolean;
}): Promise<NormalizedHackerNewsStoriesResult> => {
  const expansion = params.includeComments
    ? {
        maxCommentedStories: params.maxCommentedStories,
        maxCommentsPerPost: params.maxCommentsPerPost,
        commentDepth: params.commentDepth,
      }
    : undefined;

  return normalizeStoriesWithCommentExpansion({
    ...params,
    expansion,
  });
};

export const normalizeHackerNewsCommentSearchPass = async (params: {
  readonly client: HackerNewsClientPort;
  readonly rootStoriesById: Map<number, HackerNewsStory | null>;
  readonly comments: readonly HackerNewsStory[];
  readonly sourceKey: string;
  readonly searchQuery: string | undefined;
  readonly targetWindow?: TargetWindow;
  readonly deadline?: AbortSignal;
  readonly drainOnAbort?: boolean;
}): Promise<NormalizedHackerNewsStoriesResult> => {
  const items: FetchedSourceItem[] = [];
  const conversationUnits = new Map<string, FetchedConversationUnit>();
  const warnings: string[] = [];

  for (const comment of params.comments) {
    if (params.deadline?.aborted) throw new Error('Hacker News historical scan incomplete: duration budget exhausted');
    if (params.targetWindow !== undefined && !commentInWindow(comment, params.targetWindow)) {
      if (comment.time === undefined) warnings.push(`Hacker News comment missing timestamp (${comment.id}); comment skipped.`);
      continue;
    }
    if (comment.kind !== "comment") {
      continue;
    }

    const storyId = comment.storyId ?? await resolveHackerNewsCommentRootId({
      client: params.client,
      itemsById: params.rootStoriesById,
      comment,
      warnings,
      deadline: params.deadline,
      drainOnAbort: params.drainOnAbort,
    });
    if (storyId === null) continue;

    const rootStory = await readHackerNewsRootStory({
      client: params.client,
      rootStoriesById: params.rootStoriesById,
      storyId,
      commentId: comment.id,
      warnings,
      deadline: params.deadline,
      drainOnAbort: params.drainOnAbort,
    });

    if (rootStory === null) {
      continue;
    }

    const rootItems = normalizeHackerNewsStory(
      rootStory,
      params.sourceKey,
      params.searchQuery,
    );
    if (rootItems.length === 0) {
      warnings.push(
        `Hacker News comment coverage incomplete: root story was not projectable (comment:${comment.id}).`,
      );
      continue;
    }

    const units = normalizeHackerNewsCommentConversationUnit(
      comment,
      rootStory,
      params.sourceKey,
      params.searchQuery,
    );
    if (units.length === 0) {
      warnings.push(`Hacker News comment coverage incomplete: comment was not projectable (comment:${comment.id}).`);
      continue;
    }

    items.push(...rootItems);
    for (const unit of units) {
      conversationUnits.set(unit.providerUnitId, unit);
    }
  }

  return {
    items,
    conversationUnits: [...conversationUnits.values()],
    warnings,
  };
};

const normalizeStoriesWithCommentExpansion = async (params: {
  readonly client: HackerNewsClientPort;
  readonly stories: readonly HackerNewsStory[];
  readonly sourceKey: string;
  readonly searchQuery: string | undefined;
  readonly expansion: HackerNewsCommentExpansion | undefined;
  readonly targetWindow?: TargetWindow;
  readonly deadline?: AbortSignal;
  readonly drainOnAbort?: boolean;
}): Promise<NormalizedHackerNewsStoriesResult> => {
  const items: FetchedSourceItem[] = [];
  const conversationUnits: FetchedConversationUnit[] = [];
  const warnings: string[] = [];
  let commentedStoryCount = 0;

  for (const story of params.stories) {
    if (params.deadline?.aborted) throw new Error('Hacker News historical scan incomplete: duration budget exhausted');
    const rootItems = normalizeHackerNewsStory(
      story,
      params.sourceKey,
      params.searchQuery,
    );
    items.push(...rootItems);

    if (rootItems.length === 0 && params.targetWindow !== undefined &&
        !story.deleted && !story.dead && story.kind !== 'comment' &&
        story.time !== undefined && Number.isFinite(story.time) && story.time > 0) {
      warnings.push(`Hacker News historical story coverage incomplete: story was not projectable (story:${story.id}).`);
    }

    const rootItem = rootItems[0];
    if (rootItem === undefined || params.expansion === undefined) {
      continue;
    }
    const expansion = params.expansion;
    if (commentedStoryCount >= (expansion.maxCommentedStories ?? Number.POSITIVE_INFINITY)) {
      if (params.targetWindow !== undefined) warnings.push('Hacker News comment expansion incomplete: maxCommentedStories exceeded');
      continue;
    }
    commentedStoryCount += 1;

    let comments: readonly HackerNewsStory[];
    try {
      comments = await runBeforeDeadline(() => params.client.listStoryComments({
        storyId: story.id,
        limit: expansion.maxCommentsPerPost ?? 5,
        depth: expansion.commentDepth,
        expectedComments: story.comments,
        requireComplete: params.targetWindow !== undefined,
        deadline: params.deadline,
      }), params.deadline, params.drainOnAbort);
    } catch (error) {
      if (params.deadline?.aborted) throw error;
      warnings.push(formatCommentEnrichmentWarning(rootItem, error));
      continue;
    }

    const boundedComments = params.targetWindow === undefined ? comments : comments.filter((comment) => {
      if (comment.time === undefined) warnings.push(`Hacker News comment missing timestamp (${comment.id}); comment skipped.`);
      return commentInWindow(comment, params.targetWindow!);
    });
    for (const comment of boundedComments) {
      const units = normalizeHackerNewsCommentConversationUnit(
        comment,
        story,
        params.sourceKey,
        params.searchQuery,
      );
      if (units.length === 0) {
        warnings.push(`Hacker News comment coverage incomplete: comment was not projectable (comment:${comment.id}).`);
      }
      conversationUnits.push(...units);
    }
  }

  return { items, conversationUnits, warnings };
};

const resolveHackerNewsCommentRootId = async (params: {
  readonly client: HackerNewsClientPort;
  readonly itemsById: Map<number, HackerNewsStory | null>;
  readonly comment: HackerNewsStory;
  readonly warnings: string[];
  readonly deadline?: AbortSignal;
  readonly drainOnAbort?: boolean;
}): Promise<number | null> => {
  const visited = new Set<number>([params.comment.id]);
  let parentId = params.comment.parentId;

  for (let hops = 0; hops < maxCommentParentHops; hops += 1) {
    if (params.deadline?.aborted) throw new Error('Hacker News historical scan incomplete: duration budget exhausted');
    if (parentId === undefined || !Number.isSafeInteger(parentId) || parentId <= 0) {
      params.warnings.push(`Hacker News comment coverage incomplete: parent unavailable (comment:${params.comment.id}).`);
      return null;
    }
    if (visited.has(parentId)) {
      params.warnings.push(`Hacker News comment coverage incomplete: parent cycle (comment:${params.comment.id}).`);
      return null;
    }
    visited.add(parentId);

    let parent = params.itemsById.get(parentId);
    if (!params.itemsById.has(parentId)) {
      const currentParentId = parentId;
      try {
        parent = await runBeforeDeadline(() => params.client.getStory(currentParentId, params.deadline), params.deadline, params.drainOnAbort);
        params.itemsById.set(parentId, parent);
      } catch (error) {
        if (params.deadline?.aborted) throw error;
        const message = error instanceof Error ? error.message : "Unknown Hacker News parent lookup error";
        params.warnings.push(`Hacker News comment coverage incomplete: parent lookup failed (comment:${params.comment.id}): ${redactSensitiveText(message)}`);
        return null;
      }
    }
    if (parent === null || parent === undefined || parent.id !== parentId) {
      params.warnings.push(`Hacker News comment coverage incomplete: parent unavailable (comment:${params.comment.id}).`);
      return null;
    }
    if (parent.kind === "comment") {
      parentId = parent.parentId;
      continue;
    }
    if (parent.kind === "story" || (parent.kind === undefined && parent.title !== undefined)) {
      return parent.id;
    }
    params.warnings.push(`Hacker News comment coverage incomplete: parent type unknown (comment:${params.comment.id}).`);
    return null;
  }

  params.warnings.push(`Hacker News comment coverage incomplete: parent depth exceeded (comment:${params.comment.id}).`);
  return null;
};

const readHackerNewsRootStory = async (params: {
  readonly client: HackerNewsClientPort;
  readonly rootStoriesById: Map<number, HackerNewsStory | null>;
  readonly storyId: number;
  readonly commentId: number;
  readonly warnings: string[];
  readonly deadline?: AbortSignal;
  readonly drainOnAbort?: boolean;
}): Promise<HackerNewsStory | null> => {
  if (params.rootStoriesById.has(params.storyId)) {
    return params.rootStoriesById.get(params.storyId) ?? null;
  }

  try {
    const rootStory = await runBeforeDeadline(() => params.client.getStory(params.storyId, params.deadline), params.deadline, params.drainOnAbort);
    params.rootStoriesById.set(params.storyId, rootStory);
    if (rootStory === null) {
      params.warnings.push(
        `Hacker News comment coverage incomplete: root story was unavailable (comment:${params.commentId}).`,
      );
    }

    return rootStory;
  } catch (error) {
    if (params.deadline?.aborted) throw error;
    params.rootStoriesById.set(params.storyId, null);
    const message =
      error instanceof Error
        ? error.message
        : "Unknown Hacker News root story lookup error";
    params.warnings.push(
      `Hacker News comment coverage incomplete: root story lookup failed (comment:${params.commentId}): ${redactSensitiveText(message)}`,
    );

    return null;
  }
};

const formatCommentEnrichmentWarning = (
  item: FetchedSourceItem,
  error: unknown,
): string => {
  const message =
    error instanceof Error
      ? error.message
      : "Unknown Hacker News comment enrichment error";

  return `Hacker News comment enrichment degraded (${item.externalId}): ${redactSensitiveText(message)}`;
};
