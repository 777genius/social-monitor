import type { PreliminarySummarySourceObservation } from
  "../../domain/services/preliminary-summary-source-check";

export type PreliminarySummaryScope = Readonly<{
  tenantId: string;
  workspaceId: string;
  interestId: string;
}>;

/** Must derive access from current authenticated identity and scoped policy. */
export interface PreliminarySummaryPreviewAccess {
  check(params: Readonly<{ actorId: string; scope: PreliminarySummaryScope }>): Promise<
    "allowed" | "denied" | "unavailable"
  >;
}

/** All rows must come from one coherent, authorized, scoped read snapshot. */
export interface PreliminarySummaryPreviewSources {
  read(params: Readonly<{
    actorId: string;
    scope: PreliminarySummaryScope;
    feedItemIds: readonly string[];
  }>): Promise<
    | Readonly<{ status: "available"; observations: readonly PreliminarySummarySourceObservation[] }>
    | Readonly<{ status: "unavailable" }>
  >;
}
