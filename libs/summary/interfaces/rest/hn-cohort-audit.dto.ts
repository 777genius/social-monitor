import { ApiProperty } from "@nestjs/swagger";
import type { HnCohortAuditReport, HnCohortOverlap, HnCohortPartition } from "../../domain/hn-cohort-audit";

export class HnCohortCandidateDto {
  @ApiProperty({ pattern: "^hn:[1-9][0-9]*$" }) declare readonly externalId: string;
  @ApiProperty({ format: "date-time" }) declare readonly publishedAt: string;
  @ApiProperty({ type: String, nullable: true, maxLength: 8192 }) declare readonly observedExternalUrl: string | null;
}
export class HnCohortAuditInputDto {
  @ApiProperty({ format: "uuid" }) declare readonly interestId: string;
  @ApiProperty({ format: "uuid" }) declare readonly sourceBindingId: string;
  @ApiProperty({ format: "uuid" }) declare readonly scanPolicyId: string;
  @ApiProperty({ format: "date-time" }) declare readonly startedAt: string;
  @ApiProperty({ format: "date-time" }) declare readonly endedAt: string;
  @ApiProperty({ pattern: "^[a-f0-9]{64}$", description: "SHA256 of exact PostgreSQL config::text UTF8 bytes (postgres-jsonb-text.v1), not arbitrary legacy packet config bytes." })
  declare readonly expectedBindingConfigSha256: string;
  @ApiProperty({ type: () => [HnCohortCandidateDto], minItems: 1, maxItems: 200 }) declare readonly candidates: readonly HnCohortCandidateDto[];
}
export class HnCohortBindingObservationDto {
  @ApiProperty({ enum: ["current", "unavailable"] }) declare readonly state: "current" | "unavailable";
  @ApiProperty({ enum: ["postgres-jsonb-text.v1"] }) declare readonly configDigestEncoding: "postgres-jsonb-text.v1";
  @ApiProperty({ type: String, nullable: true }) declare readonly configSha256: string | null;
  @ApiProperty({ type: Boolean, nullable: true }) declare readonly matchesExpectedConfig: boolean | null;
}
export class HnCohortCoverageDto {
  @ApiProperty({ enum: ["caller_observations_not_upstream_attestation"] }) declare readonly source: "caller_observations_not_upstream_attestation";
  @ApiProperty({ enum: ["selected_interest_all_row_statuses_within_workspace"] }) declare readonly feed: "selected_interest_all_row_statuses_within_workspace";
  @ApiProperty({ enum: ["unknown"] }) declare readonly outsideWorkspaceKeyCollisions: "unknown";
  @ApiProperty({ enum: [false] }) declare readonly visibleRowStatusIsBrowseEligibility: false;
  @ApiProperty({ enum: [false] }) declare readonly recoveryAuthorized: false;
}
export class HnCohortAuditDto implements HnCohortAuditReport {
  @ApiProperty({ format: "date-time" }) declare readonly observedAt: string;
  @ApiProperty({ format: "uuid" }) declare readonly interestId: string;
  @ApiProperty({ format: "uuid" }) declare readonly sourceBindingId: string;
  @ApiProperty({ format: "uuid" }) declare readonly scanPolicyId: string;
  @ApiProperty({ format: "date-time" }) declare readonly startedAt: string;
  @ApiProperty({ format: "date-time" }) declare readonly endedAt: string;
  @ApiProperty({ type: Number }) declare readonly candidateCount: number;
  @ApiProperty({ type: "object", additionalProperties: { type: "integer", minimum: 0 }, description: "Mutually exclusive primary states, summing to candidateCount. Unknown includes unobservable cross-workspace key absence." })
  declare readonly partition: Readonly<Record<HnCohortPartition, number>>;
  @ApiProperty({ type: "object", additionalProperties: { type: "integer", minimum: 0 }, description: "Overlapping observational counters; not a partition and never insertion eligibility." })
  declare readonly overlaps: Readonly<Record<HnCohortOverlap, number>>;
  @ApiProperty({ type: () => HnCohortBindingObservationDto }) declare readonly binding: HnCohortBindingObservationDto;
  @ApiProperty({ type: () => HnCohortCoverageDto }) declare readonly coverage: HnCohortCoverageDto;
}
