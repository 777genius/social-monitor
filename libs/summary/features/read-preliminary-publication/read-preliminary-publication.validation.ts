import { DomainError, err, ok, type Result } from "@social-monitor/shared-kernel";

import type { PreliminaryPublicationReader } from "../../application/contracts/preliminary-publication-reader";
import type { PreliminarySummaryPreviewAccess, PreliminarySummaryScope } from "../../application/contracts/preliminary-summary-preview-access";
import { preliminarySummarySourcesMatch } from "../../domain/services/preliminary-summary-source-check";
import { sealPreliminarySummaryEdition, type PreliminarySummaryEdition } from "../../domain/value-objects/preliminary-summary-edition";

export type PublishedPreliminarySummary = Readonly<{
  kind: "published_preliminary"; publicationId: string; digest: string; edition: PreliminarySummaryEdition;
}>;

export const validPreliminaryReadScope = (actorId: unknown, scope: PreliminarySummaryScope): boolean => {
  const valid = (value: unknown): value is string => typeof value === "string" &&
    value.length > 0 && value.length <= 256 && value === value.trim();
  return valid(actorId) && valid(scope?.tenantId) && valid(scope?.workspaceId) && valid(scope?.interestId);
};

/** Revalidates authorization and the sealed, scoped source snapshot for either lookup form. */
export async function readValidatedPreliminaryPublication(input: Readonly<{
  actorId: string; scope: PreliminarySummaryScope; access: PreliminarySummaryPreviewAccess;
  read: () => ReturnType<PreliminaryPublicationReader["read"]>;
  matches: (publicationId: string, edition: PreliminarySummaryEdition) => boolean;
}>): Promise<Result<PublishedPreliminarySummary | null, DomainError>> {
  const { actorId, scope, access } = input;
  try {
    const first = await access.check({ actorId, scope });
    if (first !== "allowed") return accessFailure(first);
    const result = await input.read();
    if (result.status === "denied") return accessFailure("denied");
    if (result.status === "unavailable") return unavailable();
    if (result.status === "absent") {
      const finalAccess = await access.check({ actorId, scope });
      return finalAccess === "allowed" ? ok(null) : accessFailure(finalAccess);
    }
    if (result.status !== "available") return unavailable();
    const sealed = sealPreliminarySummaryEdition(result.edition);
    const edition = sealed.edition;
    if (result.provenance !== "editorially_prepared_preliminary" || result.digest !== sealed.digest ||
        edition.tenantId !== scope.tenantId || edition.workspaceId !== scope.workspaceId ||
        edition.interestId !== scope.interestId || !input.matches(result.publicationId, edition) ||
        !preliminarySummarySourcesMatch(sealed, result.observations)) return unavailable();
    const finalAccess = await access.check({ actorId, scope });
    if (finalAccess !== "allowed") return accessFailure(finalAccess);
    return ok(Object.freeze({ kind: "published_preliminary", publicationId: result.publicationId, digest: sealed.digest, edition }));
  } catch { return unavailable(); }
}

const unavailable = (): Result<never, DomainError> => err(new DomainError(
  "external.dependency_unavailable", "Preliminary publication is unavailable",
));
const accessFailure = (status: string): Result<never, DomainError> => status === "denied"
  ? err(new DomainError("authorization.denied", "Preliminary publication is not authorized")) : unavailable();
