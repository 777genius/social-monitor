import {
  sealPreliminarySummaryEdition,
  type PreliminarySummaryCitation,
  type SealedPreliminarySummaryEdition,
} from "../value-objects/preliminary-summary-edition";

/** A point-in-time observation supplied by a scoped, authorized source reader. */
export type PreliminarySummarySourceObservation = Readonly<{
  tenantId: string;
  workspaceId: string;
  interestId: string;
  feedItemId: string;
  sourceItemId: string;
  sourceBindingId: string;
  sourceTenantId: string;
  sourceWorkspaceId: string;
  sourceItemBindingId: string;
  sourceRevisionSha256: string;
  canonicalUrl: string;
  visibility: "visible" | "hidden";
  /** Exact UTC timestamp with six fractional digits, as read from storage. */
  feedPublishedAt: string;
}>;

/**
 * Checks an observation only. It is neither an authorization nor a lock and
 * must be repeated under the final transaction's qualified writer fence.
 */
export const preliminarySummarySourcesMatch = (
  sealed: SealedPreliminarySummaryEdition,
  observed: readonly PreliminarySummarySourceObservation[],
): boolean => {
  try {
    const checked = sealPreliminarySummaryEdition(sealed.edition);
    if (checked.digest !== sealed.digest || !Array.isArray(observed)) return false;
    const edition = checked.edition;
    const expected = new Map<string, PreliminarySummaryCitation>();
    for (const claim of edition.claims) {
      for (const citation of claim.citations) {
        const previous = expected.get(citation.feedItemId);
        if (previous !== undefined && !sameCitation(previous, citation)) return false;
        expected.set(citation.feedItemId, citation);
      }
    }
    if (observed.length !== expected.size) return false;
    const seen = new Set<string>();
    for (const source of observed) {
      if (source === null || typeof source !== "object") return false;
      const citation = expected.get(source.feedItemId);
      const published = microseconds(source.feedPublishedAt, true);
      if (citation === undefined || seen.has(source.feedItemId) || published === null ||
          source.tenantId !== edition.tenantId || source.workspaceId !== edition.workspaceId ||
          source.interestId !== edition.interestId || source.visibility !== "visible" ||
          source.sourceTenantId !== edition.tenantId || source.sourceWorkspaceId !== edition.workspaceId ||
          source.sourceItemId !== citation.sourceItemId ||
          source.sourceBindingId !== citation.sourceBindingId ||
          source.sourceItemBindingId !== citation.sourceBindingId ||
          source.sourceRevisionSha256 !== citation.sourceRevisionSha256 ||
          source.canonicalUrl !== citation.url) {
        return false;
      }
      seen.add(source.feedItemId);
    }
    return true;
  } catch {
    return false;
  }
};

const sameCitation = (a: PreliminarySummaryCitation, b: PreliminarySummaryCitation): boolean =>
  a.feedItemId === b.feedItemId && a.sourceItemId === b.sourceItemId &&
  a.sourceBindingId === b.sourceBindingId && a.sourceRevisionSha256 === b.sourceRevisionSha256 &&
  a.url === b.url;

// The assigned local day addresses the edition, not every contextual source.
// Keep exact storage timestamps valid without discarding older reviewed context.
const microseconds = (value: string, requireSixDigits = false): string | null => {
  if (typeof value !== "string") return null;
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.(\d{3}|\d{6})Z$/u.exec(value);
  if (!match) return null;
  const fraction = match[2]!;
  if (requireSixDigits && fraction.length !== 6) return null;
  const parsed = new Date(`${match[1]}.${fraction.slice(0, 3)}Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 19) !== match[1]) return null;
  return `${match[1]}.${fraction.padEnd(6, "0")}Z`;
};
