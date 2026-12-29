import type { JsonObject, TenantId, WorkspaceId } from "@social-monitor/shared-kernel";
import type { ReaderPostAssessmentAuditConfiguration } from "../../domain/reader-post-assessment-audit";

export type ReaderPostAssessmentSource = {
  readonly tenantId: TenantId; readonly workspaceId: WorkspaceId;
  readonly interestId: string; readonly sourceItemId: string;
  readonly providerKey: string; readonly canonicalUrl: string;
  readonly title: string; readonly body: string; readonly interest: string;
  readonly contentHash: string;
  readonly sourceMetadata: JsonObject; readonly providerMetadata: JsonObject;
  readonly sourceBindingConfig?: JsonObject;
};

export type ReaderPostAssessmentIdentity = {
  readonly interestId: string; readonly sourceItemId: string;
  readonly sourceRevisionKey: string; readonly sourceSnapshotSha256: string;
  readonly interestSha256: string; readonly rubricVersion: string;
  readonly rubricSha256: string; readonly inputBuilderVersion: string;
  readonly modelConfigVersion: string; readonly requestSha256: string;
  readonly quotedContext?: "not_captured";
  /** Set only after validating the retained quoted-post contract for this current input. */
  readonly quotedContextCaptured?: true;
  matchesInputSha256(value: string): boolean;
};

export type ReaderPostAssessmentPreparation =
  | { readonly kind: "ready"; readonly identity: ReaderPostAssessmentIdentity }
  | { readonly kind: "unavailable"; readonly reason:
      "unsupported_kind" | "incomplete_source" | "invalid_input" | "empty_input" | "configuration_invalid" };

/** Pure preparation from the catalog's current transaction snapshot; no scoring or database access. */
export interface ReaderPostAssessmentIdentityBuilder {
  readonly maxSourceBytes: number;
  prepare(source: ReaderPostAssessmentSource): ReaderPostAssessmentIdentity | undefined;
  /** Optional for browse-only implementations; an audit must refuse if absent. */
  readonly auditConfiguration?: ReaderPostAssessmentAuditConfiguration;
  inspect?(source: ReaderPostAssessmentSource): ReaderPostAssessmentPreparation;
}
