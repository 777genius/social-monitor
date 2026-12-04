import type { PreliminarySummaryScope } from "./preliminary-summary-preview-access";
import type { PreliminarySummarySourceObservation } from "../../domain/services/preliminary-summary-source-check";
import type { PreliminarySummaryEdition } from "../../domain/value-objects/preliminary-summary-edition";

/** Read-only snapshot. The adapter must enforce current scoped access and read
 * the active receipt, edition and current source visibility in one coherent
 * snapshot. It is not a publication or authorization implementation. */
export interface PreliminaryPublicationReader {
  read(input: Readonly<{ actorId: string; scope: PreliminarySummaryScope; publicationId: string }>): Promise<
    | Readonly<{ status: "available"; publicationId: string; digest: string;
      provenance: "editorially_prepared_preliminary"; edition: PreliminarySummaryEdition;
      observations: readonly PreliminarySummarySourceObservation[] }>
    | Readonly<{ status: "absent" | "denied" | "unavailable" }>
  >;
}

/** Resolve an exact local day in the same scoped snapshot as the content checks. */
export interface PreliminaryPublicationDayReader {
  readDay(input: Readonly<{ actorId: string; scope: PreliminarySummaryScope; localDay: string; timezone: string }> ):
    ReturnType<PreliminaryPublicationReader["read"]>;
}
