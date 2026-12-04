import { DomainError, err, type Result } from "@social-monitor/shared-kernel";

import type { PreliminaryPublicationReader } from "../../application/contracts/preliminary-publication-reader";
import type { PreliminarySummaryPreviewAccess, PreliminarySummaryScope } from "../../application/contracts/preliminary-summary-preview-access";
import { readValidatedPreliminaryPublication, validPreliminaryReadScope, type PublishedPreliminarySummary } from
  "./read-preliminary-publication.validation";

/** No publication is exposed unless its active, scoped snapshot still matches its sources. */
export class ReadPreliminaryPublicationUseCase {
  constructor(private readonly access: PreliminarySummaryPreviewAccess, private readonly reader: PreliminaryPublicationReader) {}

  async execute(input: Readonly<{ actorId: string; scope: PreliminarySummaryScope; publicationId: string }> ):
    Promise<Result<PublishedPreliminarySummary | null, DomainError>> {
    if (!validPreliminaryReadScope(input.actorId, input.scope) || typeof input.publicationId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(input.publicationId)) {
      return err(new DomainError("validation.failed", "Invalid preliminary publication request"));
    }
    const actorId = input.actorId;
    const publicationId = input.publicationId;
    const scope = Object.freeze({ tenantId: input.scope.tenantId, workspaceId: input.scope.workspaceId,
      interestId: input.scope.interestId });
    return readValidatedPreliminaryPublication({ actorId, scope, access: this.access,
      read: () => this.reader.read({ actorId, scope, publicationId }), matches: id => id === publicationId });
  }
}
