import { sealPreliminarySummaryEdition } from "../../domain/value-objects/preliminary-summary-edition";
import type { PreliminarySummarySourceObservation } from "../../domain/services/preliminary-summary-source-check";

export const discoveryTestId = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
export function discoveryFixture() {
  const scope = { tenantId: discoveryTestId(1), workspaceId: discoveryTestId(2) };
  const interestId = discoveryTestId(3), actorId = discoveryTestId(4), publicationId = discoveryTestId(8);
  const edition = sealPreliminarySummaryEdition({ schemaVersion: "preliminary-summary-edition-v1", ...scope, interestId,
    localDay: "2026-11-26", timezone: "Europe/Kyiv", periodStartedAt: "2026-11-25T22:00:00.000Z",
    periodEndedAt: "2026-11-26T22:00:00.000Z", reviewerId: actorId, reviewedAt: "2026-12-03T12:00:00.000Z",
    provenance: "editorially_prepared_preliminary", assessment: "not_jev_assessed",
    coverage: { status: "incomplete", disclosure: "Synthetic incomplete coverage." }, title: "Synthetic edition",
    claims: [{ text: "Synthetic reviewed claim.", supportingLinks: [], citations: [{ feedItemId: discoveryTestId(5),
      sourceItemId: discoveryTestId(6), sourceBindingId: discoveryTestId(7), sourceRevisionSha256: "a".repeat(64),
      url: "https://example.test/article" }] }] });
  const observations: PreliminarySummarySourceObservation[] = [{ ...scope, interestId, feedItemId: discoveryTestId(5),
    sourceItemId: discoveryTestId(6), sourceBindingId: discoveryTestId(7), sourceTenantId: scope.tenantId,
    sourceWorkspaceId: scope.workspaceId, sourceItemBindingId: discoveryTestId(7), sourceRevisionSha256: "a".repeat(64),
    canonicalUrl: "https://example.test/article", visibility: "visible", feedPublishedAt: "2026-11-26T00:00:00.000000Z" }];
  return { scope, interestId, actorId, publicationId, edition, observations,
    input: { actorId, scope, localDay: edition.edition.localDay, timezone: edition.edition.timezone },
    available: { status: "available" as const, publicationId, digest: edition.digest,
      provenance: "editorially_prepared_preliminary" as const, edition: edition.edition, observations } };
}
