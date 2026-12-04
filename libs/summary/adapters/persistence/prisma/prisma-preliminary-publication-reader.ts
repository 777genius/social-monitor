import type { PreliminaryPublicationDayReader, PreliminaryPublicationReader } from
  "../../../application/contracts/preliminary-publication-reader";
import type { PreliminarySummaryScope } from "../../../application/contracts/preliminary-summary-preview-access";
import { preliminarySummarySourcesMatch, type PreliminarySummarySourceObservation } from
  "../../../domain/services/preliminary-summary-source-check";
import { sealPreliminarySummaryEdition, type PreliminarySummaryEdition } from
  "../../../domain/value-objects/preliminary-summary-edition";
import { exactReaderSummaryWeeklyUtcDay } from "../../../domain/value-objects/reader-summary-weekly-exact-values";
import { assertReaderSummaryTimezone } from "../../../domain/value-objects/reader-summary-period";
import { preliminaryPublicationCommand, preliminaryRecord, preliminaryScope, preliminaryUuid,
  type PreliminaryPublicationSqlClient } from "./preliminary-publication-sql";

/** The fixed SQL read checks current durable ACL and every source revision in
 * the same statement as returning the active payload. A viewer need not be its reviewer. */
export class PrismaPreliminaryPublicationReader implements PreliminaryPublicationReader, PreliminaryPublicationDayReader {
  constructor(private readonly client: PreliminaryPublicationSqlClient) {}

  read(input: Readonly<{ actorId: string; scope: PreliminarySummaryScope; publicationId: string }>):
    ReturnType<PreliminaryPublicationReader["read"]> {
    return this.readTarget(input.actorId, input.scope, { publicationId: input.publicationId });
  }

  readDay(input: Readonly<{ actorId: string; scope: PreliminarySummaryScope; localDay: string; timezone: string }>):
    ReturnType<PreliminaryPublicationDayReader["readDay"]> {
    return this.readTarget(input.actorId, input.scope, { localDay: input.localDay, timezone: input.timezone });
  }

  private async readTarget(actorId: string, inputScope: PreliminarySummaryScope,
    target: Readonly<{ publicationId: string }> | Readonly<{ localDay: string; timezone: string }>):
    ReturnType<PreliminaryPublicationReader["read"]> {
    try {
      if (!preliminaryUuid(actorId)) return { status: "denied" };
      const scope = preliminaryScope(inputScope);
      if ("publicationId" in target) {
        if (!preliminaryUuid(target.publicationId)) return { status: "unavailable" };
      } else {
        exactReaderSummaryWeeklyUtcDay(target.localDay);
        assertReaderSummaryTimezone(target.timezone);
      }
      const row = await preliminaryPublicationCommand(this.client, scope, "read", { ...scope, actorId, ...target });
      if (!preliminaryRecord(row)) return { status: "unavailable" };
      if (row.status === "absent" || row.status === "denied") return { status: row.status };
      if (row.status !== "available" || !preliminaryUuid(row.publicationId) ||
        row.provenance !== "editorially_prepared_preliminary" || !Array.isArray(row.observations)) {
        return { status: "unavailable" };
      }
      const sealed = sealPreliminarySummaryEdition(row.edition as PreliminarySummaryEdition);
      const edition = sealed.edition;
      const observations = row.observations as PreliminarySummarySourceObservation[];
      if (sealed.digest !== row.digest || edition.tenantId !== scope.tenantId || edition.workspaceId !== scope.workspaceId ||
        edition.interestId !== scope.interestId || !preliminarySummarySourcesMatch(sealed, observations) ||
        ("publicationId" in target ? row.publicationId !== target.publicationId :
          edition.localDay !== target.localDay || edition.timezone !== target.timezone)) return { status: "unavailable" };
      return { status: "available", publicationId: row.publicationId, digest: sealed.digest,
        provenance: "editorially_prepared_preliminary", edition, observations };
    } catch { return { status: "unavailable" }; }
  }
}
