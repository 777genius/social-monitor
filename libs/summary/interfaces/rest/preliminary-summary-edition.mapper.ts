import type { PreliminarySummaryEdition } from "../../domain/value-objects/preliminary-summary-edition";
import type { PreliminarySummaryPreviewEditionDto } from "./preliminary-summary-preview.dto";

/** Shared response mapping preserves the distinction between editorial content and model output. */
export function preliminarySummaryEditionResponse(edition: PreliminarySummaryEdition): PreliminarySummaryPreviewEditionDto {
  return {
    schemaVersion: edition.schemaVersion, tenantId: edition.tenantId, workspaceId: edition.workspaceId,
    reviewerId: edition.reviewerId, interestId: edition.interestId, localDay: edition.localDay,
    timezone: edition.timezone, periodStartedAt: edition.periodStartedAt, periodEndedAt: edition.periodEndedAt,
    reviewedAt: edition.reviewedAt, provenance: edition.provenance, coverage: edition.coverage.status,
    coverageDisclosure: edition.coverage.disclosure, assessment: edition.assessment, title: edition.title,
    claims: edition.claims.map((claim) => ({ text: claim.text,
      citations: claim.citations.map((citation) => ({ ...citation })),
      supportingLinks: claim.supportingLinks.map((link) => ({ ...link })),
    })),
  };
}
