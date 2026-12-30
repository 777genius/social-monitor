export type HackerNewsStory = {
  readonly kind?: 'story' | 'comment';
  readonly id: number;
  readonly title?: string;
  readonly storyTitle?: string;
  readonly storyId?: number;
  readonly parentId?: number;
  readonly kids?: readonly number[];
  readonly depth?: number;
  readonly rank?: number;
  readonly url?: string;
  readonly by?: string;
  readonly time?: number;
  readonly text?: string;
  readonly score?: number;
  readonly comments?: number;
  readonly deleted?: boolean;
  readonly dead?: boolean;
};

export type HackerNewsListing = 'top' | 'new' | 'best' | 'ask' | 'show' | 'job';

export type HackerNewsSearchOptions = {
  readonly from?: Date;
  readonly to?: Date;
  /** Exhaust the bounded Algolia window or fail closed when coverage is unknown. */
  readonly requireComplete?: boolean;
  /** Optional scan-wide deadline shared across historical search passes. */
  readonly deadline?: AbortSignal;
  /** Keep live acquisition pending until an aborted HTTP operation settles. */
  readonly drainOnAbort?: boolean;
  /** Called when a bounded live search may have omitted results. */
  readonly onIncomplete?: () => void;
};

export type HackerNewsListStoryCommentsRequest = {
  readonly storyId: number;
  readonly limit: number;
  readonly depth: number;
  /** Search-hit count, when known; used to detect conflicting historical coverage. */
  readonly expectedComments?: number;
  readonly requireComplete?: boolean;
  readonly deadline?: AbortSignal;
};

export interface HackerNewsClientPort {
  searchStories(query: string, limit: number, options?: HackerNewsSearchOptions): Promise<readonly HackerNewsStory[]>;
  searchComments(query: string, limit: number, options?: HackerNewsSearchOptions): Promise<readonly HackerNewsStory[]>;
  getStory(id: number, deadline?: AbortSignal): Promise<HackerNewsStory | null>;
  listStoryComments(request: HackerNewsListStoryCommentsRequest): Promise<readonly HackerNewsStory[]>;
  listStories(listing: HackerNewsListing, limit: number, onIncomplete?: () => void, deadline?: AbortSignal): Promise<readonly HackerNewsStory[]>;
}
