import type { JsonObject, TenantScope } from "@social-monitor/shared-kernel";
import type { HnCohortAuditReport } from "../../domain/hn-cohort-audit";

export type HnCohortCandidate = {
  readonly externalId: string;
  readonly publishedAt: string;
  readonly observedExternalUrl: string | null;
};
export type HnCohortAuditQuery = TenantScope & {
  readonly interestId: string;
  readonly sourceBindingId: string;
  readonly scanPolicyId: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly expectedBindingConfigSha256: string;
  readonly candidates: readonly HnCohortCandidate[];
};
export interface HnCohortAuditCatalog {
  /** One bounded scoped read-only snapshot. No provider, queue or repair effects. */
  audit(query: HnCohortAuditQuery): Promise<HnCohortAuditReport>;
}
export interface HnCohortProjectionIdentity {
  archiveKey(candidate: HnCohortCandidate, sourceBindingId: string): string;
  currentSourceKey(source: {
    readonly canonicalUrl: string; readonly sourceBindingId: string; readonly metadata: JsonObject;
  }): string;
}
