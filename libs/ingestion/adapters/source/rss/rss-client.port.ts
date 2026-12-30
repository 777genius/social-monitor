export type RssTextType = 'text' | 'html' | 'xhtml' | 'unsupported';

type RssFeedItemFields = {
  readonly guid?: string;
  readonly link?: string;
  readonly title?: string;
  readonly content?: string;
  /** Explicit supplier completeness evidence; an XML tag name or length is not evidence. */
  readonly contentComplete?: boolean;
  readonly author?: string;
  readonly mediaThumbnailUrl?: string;
  readonly mediaContentUrl?: string;
  readonly mediaContentType?: string;
  readonly enclosureUrl?: string;
  readonly enclosureType?: string;
  readonly publishedAt?: Date;
  /** GUID-less Atom <updated> is mutable scan time, not publication identity. */
  readonly publishedAtFromUpdated?: boolean;
};

type XhtmlReadability = { readonly title: boolean; readonly content: boolean };
type NonXhtmlTextType = Exclude<RssTextType, 'xhtml'>;

/** A client must supply an XML-semantic decision for every XHTML construct it returns. */
export type RssFeedItem = RssFeedItemFields & (
  | { readonly titleType: 'xhtml'; readonly contentType?: RssTextType; readonly xhtmlReadability: XhtmlReadability }
  | { readonly titleType?: RssTextType; readonly contentType: 'xhtml'; readonly xhtmlReadability: XhtmlReadability }
  | { readonly titleType?: NonXhtmlTextType; readonly contentType?: NonXhtmlTextType; readonly xhtmlReadability?: never }
);

/** Bounded hashes of publication revisions consumed from an unfinished feed. */
export type RssFeedContinuation = {
  readonly scope: string;
  readonly snapshot: string;
  readonly seen: readonly string[];
  readonly cutoff?: number;
  readonly coverageUnknown?: true;
};

export type RssReadFeedOptions = {
  readonly signal?: AbortSignal;
  readonly continuation?: RssFeedContinuation;
  readonly coverageUnknown?: true;
  readonly maxItemAgeHours?: number;
  readonly etag?: string;
  readonly lastModified?: string;
  readonly targetPublishedWindow?: {
    readonly startInclusive: Date;
    readonly endExclusive: Date;
  };
};

export type RssReadFeedResult = {
  readonly continuation?: RssFeedContinuation;
  readonly coverageUnknown?: true;
  /** Full-document time bound, before page selection. */
  readonly newestPublishedAt?: Date;
  readonly recencyFiltered?: true;
  readonly items: readonly RssFeedItem[];
  /** Feed entries the XML parser could not normalize into an item. */
  readonly rejectedEntries?: number;
  readonly etag?: string;
  readonly lastModified?: string;
  readonly notModified?: boolean;
  /** More matching entries existed than the requested item limit. */
  readonly truncated?: boolean;
};

export interface RssClientPort {
  readFeed(feedUrl: string, limit: number, options?: RssReadFeedOptions): Promise<RssReadFeedResult>;
}
