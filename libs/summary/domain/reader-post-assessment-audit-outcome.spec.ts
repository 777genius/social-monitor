import { aggregateReaderPostAssessmentAudit, type ReaderPostAssessmentAuditConfiguration } from "./reader-post-assessment-audit";
import { readerPostAssessmentAuditOutcome, type ReaderPostAssessmentAuditObservation } from "./reader-post-assessment-audit-outcome";

const row = (patch: Partial<ReaderPostAssessmentAuditObservation> = {}): ReaderPostAssessmentAuditObservation => ({
  matchesInput: true, unexpired: true, activelyPinned: false, state: "assessed", validResult: true, ageMs: 500, ...patch,
});
const config: ReaderPostAssessmentAuditConfiguration = { provider: "synthetic", requestedModel: "synthetic-model",
  modelConfigVersion: "synthetic-v1", inputBuilderVersion: "synthetic-v1", rubricVersion: "synthetic-v1",
  rubricSha256: "a".repeat(64), resultSchemaVersion: "reader_value.v1" };

describe("assessment audit reason partition", () => {
  it.each([
    { rows: [], any: false, reason: "missing" }, { rows: [], any: true, reason: "stale_identity" },
    { rows: [row({ matchesInput: false })], any: true, reason: "input_mismatch" },
    { rows: [row({ unexpired: false })], any: true, reason: "expired" },
    { rows: [row({ validResult: false })], any: true, reason: "invalid_result" },
    ...["pending", "running", "retryable_failed", "permanent_failed"].map(state => ({ rows: [row({ state })], any: true, reason: state })),
    { rows: [row({ state: "future-state" })], any: true, reason: "unknown_state" },
    { rows: [row({ state: "running" }), row({ state: "pending" })], any: true, reason: "ambiguous" },
  ])("classifies $reason without treating null browse labels as a reason", ({ rows, any, reason }) => {
    expect(readerPostAssessmentAuditOutcome(rows, any).reason).toBe(reason);
  });

  it("keeps valid results authoritative and counts overlapping current backlog separately", () => {
    expect(readerPostAssessmentAuditOutcome([row(), row({ state: "pending", ageMs: 600 })], true))
      .toEqual({ reason: "valid", backlogAgeMs: 600 });
    expect(readerPostAssessmentAuditOutcome([row({ state: "pending", unexpired: false, activelyPinned: true })], true))
      .toEqual({ reason: "expired", backlogAgeMs: 500 });
    expect(readerPostAssessmentAuditOutcome([row({ state: "running", unexpired: false })], true))
      .toEqual({ reason: "expired" });
    expect(readerPostAssessmentAuditOutcome([row({ state: "running", matchesInput: false })], true))
      .toEqual({ reason: "input_mismatch" });
  });

  it("partitions exact provider denominators, preserves separate backlog and handles an empty window", () => {
    const result = aggregateReaderPostAssessmentAudit([
      { providerKey: "telegram", reason: "incomplete_source" }, { providerKey: "rss", reason: "valid" },
      { providerKey: "rss", reason: "expired", backlogAgeMs: 1000 },
    ], config);
    expect(result.total).toMatchObject({ denominator: 3, backlogCount: 1, oldestBacklogAgeMs: 1000 });
    expect(Object.values(result.total.reasons).reduce((sum, value) => sum + value, 0)).toBe(3);
    expect(result.providers.map(provider => [provider.providerKey, provider.denominator])).toEqual([["rss", 2], ["telegram", 1]]);
    expect(aggregateReaderPostAssessmentAudit([], config).total).toMatchObject({ denominator: 0, backlogCount: 0, oldestBacklogAgeMs: null });
  });
});
