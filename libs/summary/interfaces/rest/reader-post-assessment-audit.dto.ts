import { ApiProperty } from "@nestjs/swagger";
import type { ReaderPostAssessmentAuditReason } from "../../domain/reader-post-assessment-audit";

export class ReaderPostAssessmentAuditConfigurationDto {
  @ApiProperty({ description: "Configured scoring provider; not an attestation of each historical provider call." }) declare readonly provider: string;
  @ApiProperty() declare readonly requestedModel: string;
  @ApiProperty() declare readonly modelConfigVersion: string;
  @ApiProperty() declare readonly inputBuilderVersion: string;
  @ApiProperty() declare readonly rubricVersion: string;
  @ApiProperty() declare readonly rubricSha256: string;
  @ApiProperty({ description: "Actual result validator schema; invalid or oversized saved results are unavailable, never valid." })
  declare readonly resultSchemaVersion: string;
}

export class ReaderPostAssessmentAuditCountsDto {
  @ApiProperty({ minimum: 0, description: "Visible, safe, deduplicated collected posts in this exact selected window; not upstream coverage." })
  declare readonly denominator: number;
  @ApiProperty({ type: "object", additionalProperties: { type: "integer", minimum: 0 },
    description: "Closed partition: valid, unsupported_kind, incomplete_source, invalid_input, empty_input, configuration_invalid, missing, stale_identity, input_mismatch, expired, pending, running, retryable_failed, permanent_failed, invalid_result, ambiguous, unknown_state. Counts sum to denominator. Valid wins; otherwise no current identity, input mismatch, expiry, mixed states, then current state are considered in order." })
  declare readonly reasons: Readonly<Record<ReaderPostAssessmentAuditReason, number>>;
  @ApiProperty({ minimum: 0, description: "Current-input pending/running/retryable work, unexpired or actively pinned, in this selected visible window only. Separate from the reason partition: expired pinned work may count here with reason expired." })
  declare readonly backlogCount: number;
  @ApiProperty({ type: Number, nullable: true, minimum: 0, description: "Age since creation of oldest eligible backlog row; null when none. Not a global worker-health signal." })
  declare readonly oldestBacklogAgeMs: number | null;
}

export class ReaderPostAssessmentAuditProviderDto extends ReaderPostAssessmentAuditCountsDto {
  @ApiProperty() declare readonly providerKey: string;
}

export class ReaderPostAssessmentAuditDto {
  @ApiProperty() declare readonly observedAt: string;
  @ApiProperty() declare readonly interestId: string;
  @ApiProperty() declare readonly startedAt: string;
  @ApiProperty() declare readonly endedAt: string;
  @ApiProperty({ type: () => ReaderPostAssessmentAuditConfigurationDto }) declare readonly configuration: ReaderPostAssessmentAuditConfigurationDto;
  @ApiProperty({ type: () => ReaderPostAssessmentAuditCountsDto }) declare readonly total: ReaderPostAssessmentAuditCountsDto;
  @ApiProperty({ type: () => [ReaderPostAssessmentAuditProviderDto] }) declare readonly providers: readonly ReaderPostAssessmentAuditProviderDto[];
}
