import type { PreliminarySummaryEdition } from "../../domain/value-objects/preliminary-summary-edition";
import type { PreliminarySummaryPreviewRequestDto } from "./preliminary-summary-preview.dto";

/** Trusted scope and reviewer come only from authenticated request context. */
export function preliminarySummaryEditionRequest(input: Readonly<{
  tenantId: string; workspaceId: string; reviewerId: string; body: PreliminarySummaryPreviewRequestDto;
}>): PreliminarySummaryEdition {
  const { tenantId, workspaceId, reviewerId, body } = input;
  return { schemaVersion: "preliminary-summary-edition-v1", tenantId, workspaceId, reviewerId, interestId: body.interestId,
    localDay: body.localDay, timezone: body.timezone, periodStartedAt: body.periodStartedAt, periodEndedAt: body.periodEndedAt,
    reviewedAt: body.reviewedAt, provenance: "editorially_prepared_preliminary", assessment: "not_jev_assessed",
    coverage: { status: "incomplete", disclosure: body.coverageDisclosure }, title: body.title,
    claims: body.claims.map(claim => ({ text: claim.text,
      citations: claim.citations.map(citation => ({ feedItemId: citation.feedItemId, sourceItemId: citation.sourceItemId,
        sourceBindingId: citation.sourceBindingId, sourceRevisionSha256: citation.sourceRevisionSha256, url: citation.url })),
      supportingLinks: claim.supportingLinks.map(link => ({ label: link.label, url: link.url })),
    })),
  };
}
