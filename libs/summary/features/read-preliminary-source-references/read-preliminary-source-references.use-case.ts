import { DomainError, err, ok, validateOutboundUrl, type Result } from "@social-monitor/shared-kernel";

import type {
  PreliminarySummaryPreviewAccess, PreliminarySummaryPreviewSources, PreliminarySummaryScope,
} from "../../application/contracts/preliminary-summary-preview-access";
import type { PreliminarySummarySourceObservation } from "../../domain/services/preliminary-summary-source-check";
import type { PreliminarySummaryCitation } from "../../domain/value-objects/preliminary-summary-edition";

export type PreliminarySourceReferences = Readonly<{
  kind: "preliminary_source_references";
  references: readonly PreliminarySummaryCitation[];
}>;

/** Current citation identities only; the editor must still review and preview the edition. */
export class ReadPreliminarySourceReferencesUseCase {
  constructor(private readonly access: PreliminarySummaryPreviewAccess,
    private readonly sources: PreliminarySummaryPreviewSources) {}

  async execute(input: Readonly<{
    actorId: string; scope: PreliminarySummaryScope; feedItemIds: readonly string[];
  }>): Promise<Result<PreliminarySourceReferences, DomainError>> {
    if (!validUuid(input.actorId) || !validUuid(input.scope?.tenantId) ||
        !validUuid(input.scope?.workspaceId) || !validUuid(input.scope?.interestId) ||
        !Array.isArray(input.feedItemIds) || input.feedItemIds.length < 1 || input.feedItemIds.length > 100) {
      return invalid();
    }
    const actorId = input.actorId;
    const scope = Object.freeze({ tenantId: input.scope.tenantId,
      workspaceId: input.scope.workspaceId, interestId: input.scope.interestId });
    const feedItemIds = Object.freeze([...input.feedItemIds]);
    if (feedItemIds.some((id) => !validUuid(id)) || new Set(feedItemIds).size !== feedItemIds.length) return invalid();
    try {
      const initial = await this.access.check({ actorId, scope });
      if (initial !== "allowed") return accessFailure(initial);
      const result = await this.sources.read({ actorId, scope, feedItemIds });
      if (result.status !== "available") return unavailable();
      const references = currentReferences(scope, feedItemIds, result.observations);
      if (references === null) return err(new DomainError(
        "operation.conflict", "Preliminary sources changed or are unavailable",
      ));
      const final = await this.access.check({ actorId, scope });
      if (final !== "allowed") return accessFailure(final);
      return ok(Object.freeze({ kind: "preliminary_source_references", references }));
    } catch { return unavailable(); }
  }
}

const currentReferences = (scope: PreliminarySummaryScope, ids: readonly string[],
  observations: readonly PreliminarySummarySourceObservation[]): readonly PreliminarySummaryCitation[] | null => {
  if (!Array.isArray(observations) || observations.length !== ids.length) return null;
  const expected = new Set(ids);
  const references = new Map<string, PreliminarySummaryCitation>();
  for (const source of observations) {
    if (source === null || typeof source !== "object" || !expected.has(source.feedItemId) ||
        references.has(source.feedItemId) || source.visibility !== "visible" ||
        source.tenantId !== scope.tenantId || source.workspaceId !== scope.workspaceId ||
        source.interestId !== scope.interestId || source.sourceTenantId !== scope.tenantId ||
        source.sourceWorkspaceId !== scope.workspaceId || !validUuid(source.sourceItemId) ||
        !validUuid(source.sourceBindingId) || source.sourceItemBindingId !== source.sourceBindingId ||
        typeof source.sourceRevisionSha256 !== "string" || !/^[0-9a-f]{64}$/u.test(source.sourceRevisionSha256) ||
        typeof source.canonicalUrl !== "string" || source.canonicalUrl.length > 2_048 ||
        source.canonicalUrl !== source.canonicalUrl.trim()) return null;
    const url = validateOutboundUrl(source.canonicalUrl, {
      label: "Preliminary summary link", allowedProtocols: ["https:"],
    });
    if (!url.ok || url.url.href !== source.canonicalUrl) return null;
    references.set(source.feedItemId, Object.freeze({ feedItemId: source.feedItemId,
      sourceItemId: source.sourceItemId, sourceBindingId: source.sourceBindingId,
      sourceRevisionSha256: source.sourceRevisionSha256, url: source.canonicalUrl }));
  }
  return Object.freeze(ids.map((id) => references.get(id)!));
};

const validUuid = (value: unknown): value is string => typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value);
const invalid = (): Result<never, DomainError> => err(new DomainError(
  "validation.failed", "Invalid preliminary source request",
));
const unavailable = (): Result<never, DomainError> => err(new DomainError(
  "external.dependency_unavailable", "Preliminary source references are unavailable",
));
const accessFailure = (status: string): Result<never, DomainError> => status === "denied"
  ? err(new DomainError("authorization.denied", "Preliminary source references are not authorized")) : unavailable();
