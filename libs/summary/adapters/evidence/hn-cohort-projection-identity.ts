import type { JsonObject } from "@social-monitor/shared-kernel";
import type { HnCohortCandidate, HnCohortProjectionIdentity } from "../../application/contracts/hn-cohort-audit";

/** Composition supplies authoritative source/archive, sanitation and feed identity functions. */
export class HnCohortProjectionIdentityAdapter implements HnCohortProjectionIdentity {
  constructor(
    private readonly archiveUrl: (externalId: string, url: string | null) => string,
    private readonly sanitizeUrl: (url: string) => string,
    private readonly feedKey: (source: { readonly canonicalUrl: string; readonly sourceBindingId: string; readonly providerMetadata?: JsonObject }) => string,
  ) {}

  archiveKey(candidate: HnCohortCandidate, sourceBindingId: string): string {
    return this.feedKey({ canonicalUrl: this.sanitizeUrl(this.archiveUrl(candidate.externalId, candidate.observedExternalUrl)), sourceBindingId });
  }

  currentSourceKey(source: { readonly canonicalUrl: string; readonly sourceBindingId: string; readonly metadata: JsonObject }): string {
    return this.feedKey({ canonicalUrl: source.canonicalUrl, sourceBindingId: source.sourceBindingId, providerMetadata: source.metadata });
  }
}
