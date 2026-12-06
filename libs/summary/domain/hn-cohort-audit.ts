export const HN_COHORT_PARTITION = [
  "unknown", "source_present_other_binding_or_key_conflict", "source_present_nonvisible_link",
  "source_present_visible_row_status", "source_present_missing_link", "source_absent_cohort_key_collision",
  "source_absent_existing_key_collision", "source_absent_no_matching_key",
] as const;
export type HnCohortPartition = typeof HN_COHORT_PARTITION[number];

export type HnCohortObservation = {
  readonly unknown: boolean;
  readonly sourcePresent: boolean;
  readonly sourceOtherBinding: boolean;
  readonly visibleLink: boolean;
  readonly nonvisibleLink: boolean;
  readonly tombstonedLink: boolean;
  readonly keyConflict: boolean;
  readonly otherProviderKey: boolean;
  readonly otherBindingKey: boolean;
  readonly nonvisibleKey: boolean;
  readonly cohortKeyCollision: boolean;
  readonly sourceOutsideWindow: boolean;
  readonly sourceDeletionFlag: boolean;
  readonly noMatchingScopedKey: boolean;
};
export const HN_COHORT_OVERLAPS = [
  "sourcePresent", "sourceOtherBinding", "visibleLink", "nonvisibleLink", "tombstonedLink",
  "keyConflict", "otherProviderKey", "otherBindingKey", "nonvisibleKey", "cohortKeyCollision",
  "sourceOutsideWindow", "sourceDeletionFlag", "noMatchingScopedKey",
] as const;
export type HnCohortOverlap = typeof HN_COHORT_OVERLAPS[number];

export function aggregateHnCohortAudit(observations: readonly HnCohortObservation[]) {
  const partition = Object.fromEntries(HN_COHORT_PARTITION.map(key => [key, 0])) as Record<HnCohortPartition, number>;
  const overlaps = Object.fromEntries(HN_COHORT_OVERLAPS.map(key => [key, 0])) as Record<HnCohortOverlap, number>;
  for (const row of observations) {
    for (const key of HN_COHORT_OVERLAPS) if (row[key]) overlaps[key] += 1;
    let state: HnCohortPartition;
    if (row.unknown) state = "unknown";
    else if (row.sourcePresent) {
      if (row.sourceOtherBinding || row.keyConflict || row.otherBindingKey || row.otherProviderKey) state = "source_present_other_binding_or_key_conflict";
      else if (row.nonvisibleLink) state = "source_present_nonvisible_link";
      else if (row.visibleLink) state = "source_present_visible_row_status";
      else state = "source_present_missing_link";
    } else if (row.cohortKeyCollision) state = "source_absent_cohort_key_collision";
    else if (row.keyConflict) state = "source_absent_existing_key_collision";
    else state = "source_absent_no_matching_key";
    partition[state] += 1;
  }
  return { candidateCount: observations.length, partition, overlaps };
}

export type HnCohortAuditReport = ReturnType<typeof aggregateHnCohortAudit> & {
  readonly observedAt: string;
  readonly interestId: string;
  readonly sourceBindingId: string;
  readonly scanPolicyId: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly binding: {
    readonly state: "current" | "unavailable";
    readonly configDigestEncoding: "postgres-jsonb-text.v1";
    readonly configSha256: string | null;
    readonly matchesExpectedConfig: boolean | null;
  };
  readonly coverage: {
    readonly source: "caller_observations_not_upstream_attestation";
    readonly feed: "selected_interest_all_row_statuses_within_workspace";
    readonly outsideWorkspaceKeyCollisions: "unknown";
    readonly visibleRowStatusIsBrowseEligibility: false;
    readonly recoveryAuthorized: false;
  };
};
