import { DomainError } from "@social-monitor/shared-kernel";

/** Closed read outcomes; none of these outcomes authorizes scoring or repair. */
export const READER_POST_ASSESSMENT_AUDIT_REASONS = [
  "valid", "unsupported_kind", "incomplete_source", "invalid_input", "empty_input", "configuration_invalid",
  "missing", "stale_identity", "input_mismatch", "expired", "pending", "running",
  "retryable_failed", "permanent_failed", "invalid_result", "ambiguous", "unknown_state",
] as const;

export type ReaderPostAssessmentAuditReason = typeof READER_POST_ASSESSMENT_AUDIT_REASONS[number];
export type ReaderPostAssessmentAuditEntry = {
  readonly providerKey: string;
  readonly reason: ReaderPostAssessmentAuditReason;
  /** Current input, live scope and unexpired or actively pinned work only. */
  readonly backlogAgeMs?: number;
};

export type ReaderPostAssessmentAuditCounts = {
  readonly denominator: number;
  readonly reasons: Readonly<Record<ReaderPostAssessmentAuditReason, number>>;
  readonly backlogCount: number;
  /** null means no eligible work in this selected visible window, not global health. */
  readonly oldestBacklogAgeMs: number | null;
};

export type ReaderPostAssessmentAuditConfiguration = {
  readonly provider: string;
  readonly requestedModel: string;
  readonly modelConfigVersion: string;
  readonly inputBuilderVersion: string;
  readonly rubricVersion: string;
  readonly rubricSha256: string;
  readonly resultSchemaVersion: string;
};

export type ReaderPostAssessmentAuditReport = {
  readonly observedAt: string;
  readonly interestId: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly configuration: ReaderPostAssessmentAuditConfiguration;
  readonly total: ReaderPostAssessmentAuditCounts;
  readonly providers: readonly (ReaderPostAssessmentAuditCounts & { readonly providerKey: string })[];
};

export function aggregateReaderPostAssessmentAudit(
  entries: readonly ReaderPostAssessmentAuditEntry[],
  configuration: ReaderPostAssessmentAuditConfiguration,
): Pick<ReaderPostAssessmentAuditReport, "configuration" | "total" | "providers"> {
  const count = (rows: readonly ReaderPostAssessmentAuditEntry[]): ReaderPostAssessmentAuditCounts => {
    const reasons = Object.fromEntries(READER_POST_ASSESSMENT_AUDIT_REASONS.map(reason => [reason, 0])) as
      Record<ReaderPostAssessmentAuditReason, number>;
    let backlogCount = 0, oldestBacklogAgeMs: number | null = null;
    for (const row of rows) {
      if (!Object.hasOwn(reasons, row.reason)) throw new DomainError("operation.conflict", "Unknown assessment audit outcome");
      reasons[row.reason] += 1;
      if (row.backlogAgeMs !== undefined) {
        if (!Number.isSafeInteger(row.backlogAgeMs) || row.backlogAgeMs < 0) {
          throw new DomainError("operation.conflict", "Invalid assessment backlog age");
        }
        backlogCount += 1;
        oldestBacklogAgeMs = Math.max(oldestBacklogAgeMs ?? 0, row.backlogAgeMs);
      }
    }
    return { denominator: rows.length, reasons, backlogCount, oldestBacklogAgeMs };
  };
  const providers = [...new Set(entries.map(entry => entry.providerKey))].sort().map(providerKey => ({
    providerKey, ...count(entries.filter(entry => entry.providerKey === providerKey)),
  }));
  return { configuration: { ...configuration }, total: count(entries), providers };
}
