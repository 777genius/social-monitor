import type { ReaderPostAssessmentAuditReason } from "./reader-post-assessment-audit";

export type ReaderPostAssessmentAuditObservation = {
  readonly matchesInput: boolean;
  readonly unexpired: boolean;
  readonly activelyPinned: boolean;
  readonly state: string;
  readonly validResult: boolean;
  readonly ageMs: number;
};

/** A partition of saved read outcomes, never a scoring eligibility decision.
 * Valid wins over concurrent saved work; otherwise identity absence, input
 * mismatch and expiry precede current-state ambiguity/status. Backlog is a
 * separate metric and can overlap valid or expired outcomes. */
export function readerPostAssessmentAuditOutcome(
  observations: readonly ReaderPostAssessmentAuditObservation[], anyScopedAssessment: boolean,
): { readonly reason: ReaderPostAssessmentAuditReason; readonly backlogAgeMs?: number } {
  const current = observations.filter(row => row.matchesInput);
  const live = current.filter(row => row.unexpired);
  const backlog = current.filter(row => (row.unexpired || row.activelyPinned) &&
    ["pending", "running", "retryable_failed"].includes(row.state));
  const backlogAge = backlog.length === 0 ? {} : { backlogAgeMs: Math.max(...backlog.map(row => row.ageMs)) };
  let reason: ReaderPostAssessmentAuditReason;
  if (live.some(row => row.state === "assessed" && row.validResult)) reason = "valid";
  else if (observations.length === 0) reason = anyScopedAssessment ? "stale_identity" : "missing";
  else if (current.length === 0) reason = "input_mismatch";
  else if (live.length === 0) reason = "expired";
  else {
    const states = new Set(live.map(row => row.state));
    const state = live[0]!.state;
    reason = states.size > 1 ? "ambiguous" : state === "assessed" ? "invalid_result" :
      state === "pending" || state === "running" || state === "retryable_failed" || state === "permanent_failed"
        ? state : "unknown_state";
  }
  return { reason, ...backlogAge };
}
