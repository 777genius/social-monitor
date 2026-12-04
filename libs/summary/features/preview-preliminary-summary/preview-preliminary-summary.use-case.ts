import { DomainError, err, ok, type Result } from "@social-monitor/shared-kernel";

import type {
  PreliminarySummaryPreviewAccess,
  PreliminarySummaryPreviewSources,
  PreliminarySummaryScope,
} from "../../application/contracts/preliminary-summary-preview-access";
import { preliminarySummarySourcesMatch } from "../../domain/services/preliminary-summary-source-check";
import {
  sealPreliminarySummaryEdition,
  type PreliminarySummaryEdition,
  type SealedPreliminarySummaryEdition,
} from "../../domain/value-objects/preliminary-summary-edition";

export type PreliminarySummaryPreview = Readonly<{
  kind: "preliminary_preview";
  edition: PreliminarySummaryEdition;
  digest: string;
}>;

/** This read-only preview is not a publication or authority to publish. */
export class PreviewPreliminarySummaryUseCase {
  constructor(
    private readonly access: PreliminarySummaryPreviewAccess,
    private readonly sources: PreliminarySummaryPreviewSources,
  ) {}

  async execute(command: Readonly<{
    /** Supplied by verified authentication, never accepted from edition text. */
    actorId: string;
    edition: PreliminarySummaryEdition;
  }>): Promise<Result<PreliminarySummaryPreview, DomainError>> {
    let sealed: SealedPreliminarySummaryEdition;
    try {
      sealed = sealPreliminarySummaryEdition(command.edition);
    } catch {
      return err(new DomainError("validation.failed", "Invalid preliminary edition"));
    }
    const edition = sealed.edition;
    if (typeof command.actorId !== "string" || command.actorId !== edition.reviewerId) {
      return err(new DomainError("authorization.denied", "Preliminary preview is not authorized"));
    }
    const actorId = command.actorId;
    const scope: PreliminarySummaryScope = Object.freeze({
      tenantId: edition.tenantId, workspaceId: edition.workspaceId, interestId: edition.interestId,
    });
    try {
      const initial = await this.access.check({ actorId, scope });
      if (initial !== "allowed") return accessFailure(initial);
      const feedItemIds = Object.freeze([...new Set(edition.claims.flatMap(
        (claim) => claim.citations.map((citation) => citation.feedItemId),
      ))]);
      const result = await this.sources.read({ actorId, scope, feedItemIds });
      if (result.status !== "available") return unavailable();
      if (!preliminarySummarySourcesMatch(sealed, result.observations)) {
        return err(new DomainError("operation.conflict", "Preliminary sources changed or are unavailable"));
      }
      const final = await this.access.check({ actorId, scope });
      if (final !== "allowed") return accessFailure(final);
      return ok(Object.freeze({ kind: "preliminary_preview", edition, digest: sealed.digest }));
    } catch {
      return unavailable();
    }
  }
}

const unavailable = (): Result<never, DomainError> => err(new DomainError(
  "external.dependency_unavailable", "Preliminary preview is unavailable",
));

const accessFailure = (result: string): Result<never, DomainError> =>
  result === "denied"
    ? err(new DomainError("authorization.denied", "Preliminary preview is not authorized"))
    : unavailable();
