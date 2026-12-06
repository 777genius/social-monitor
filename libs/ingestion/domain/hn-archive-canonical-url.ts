/** Archive stories preserve the observed article URL; self posts use discussion identity.
 * Selects identity only, without validating upstream evidence or fetching URLs. */
export const hnArchiveCanonicalUrl = (externalId: string, observedExternalUrl: string | null): string =>
  observedExternalUrl ?? `https://news.ycombinator.com/item?id=${externalId.slice(3)}`;
