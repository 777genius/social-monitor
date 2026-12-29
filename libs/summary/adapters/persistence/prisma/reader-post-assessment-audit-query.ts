import { DomainError } from "@social-monitor/shared-kernel";
import { validateReaderValueAnswers } from "@social-monitor/relevance/domain/reader-value/reader-value-assessment";
import type { ReaderPostAssessmentIdentity } from "../../../application/contracts/reader-post-assessment-identity";
import type { ReaderPostWindow } from "../../../application/contracts/reader-post-catalog";
import { readerPostAssessmentAuditOutcome } from "../../../domain/reader-post-assessment-audit-outcome";

type AuditRow = { id: string; any_scoped: boolean; state: string | null; input_sha256: string | null;
  unexpired: boolean | null; actively_pinned: boolean | null; age_ms: string | null; result: unknown };
type SqlReader = { $queryRawUnsafe<T>(sql: string, ...values: unknown[]): Promise<T> };

/** Same caller-owned read-only snapshot and tenant scope as the browse projection. */
export async function readReaderPostAssessmentAudit(tx: SqlReader, window: ReaderPostWindow,
  batch: readonly object[], prepared: ReadonlyMap<string, ReaderPostAssessmentIdentity>) {
  const rows = await tx.$queryRawUnsafe<AuditRow[]>(`
    SELECT p.id::text, EXISTS (SELECT 1 FROM reader_value_assessments old
      WHERE old.tenant_id=$1::uuid AND old.workspace_id=$2::uuid
        AND old.interest_id=p.interest_id AND old.source_item_id=p.source_item_id) AS any_scoped,
      r.state,r.input_sha256,r.unexpired,r.actively_pinned,r.age_ms,r.result
    FROM jsonb_to_recordset($3::jsonb) AS p(id uuid,interest_id uuid,source_item_id uuid,
      source_revision_key text,source_snapshot_sha256 text,interest_sha256 text,rubric_version text,
      rubric_sha256 text,input_builder_version text,model_config_version text,request_sha256 text)
    LEFT JOIN LATERAL (
      SELECT a.state,a.input_sha256,a.expires_at>transaction_timestamp() AS unexpired,
        EXISTS (SELECT 1 FROM reader_summary_jobs j WHERE j.tenant_id=a.tenant_id
          AND j.workspace_id=a.workspace_id AND j.id=ANY(a.pinned_job_ids)
          AND j.status IN ('REQUESTED','RUNNING')) AS actively_pinned,
        GREATEST(0,floor(extract(epoch FROM (transaction_timestamp()-a.created_at))*1000))::text AS age_ms,
        CASE WHEN octet_length(a.result::text)<=8192 THEN a.result ELSE NULL END AS result
      FROM reader_value_assessments a WHERE a.tenant_id=$1::uuid AND a.workspace_id=$2::uuid
        AND a.interest_id=p.interest_id AND a.source_item_id=p.source_item_id
        AND a.source_revision_key=p.source_revision_key AND a.source_snapshot_sha256=p.source_snapshot_sha256
        AND a.interest_sha256=p.interest_sha256 AND a.rubric_version=p.rubric_version
        AND a.rubric_sha256=p.rubric_sha256 AND a.input_builder_version=p.input_builder_version
        AND a.model_config_version=p.model_config_version AND a.request_sha256=p.request_sha256
      ORDER BY a.id LIMIT 17
    ) r ON true ORDER BY p.id`, window.tenantId, window.workspaceId, JSON.stringify(batch));
  const groups = new Map<string, AuditRow[]>();
  for (const row of rows) {
    if (!prepared.has(row.id)) throw new DomainError("operation.conflict", "Invalid assessment audit identity");
    const group = groups.get(row.id) ?? []; group.push(row); groups.set(row.id, group);
    if (group.length > 16) throw new DomainError("operation.conflict", "Assessment audit identity limit exceeded");
  }
  const outcomes = new Map<string, ReturnType<typeof readerPostAssessmentAuditOutcome>>();
  const answers = new Map<string, { usefulness: string; relevance: string }>();
  for (const [id, input] of prepared) {
    const group = groups.get(id);
    if (group === undefined) throw new DomainError("operation.conflict", "Incomplete assessment audit snapshot");
    const observations = group.filter(row => row.state !== null).map(row => {
      const ageMs = Number(row.age_ms);
      if (row.age_ms === null || !Number.isSafeInteger(ageMs) || ageMs < 0) {
        throw new DomainError("operation.conflict", "Invalid assessment backlog age");
      }
      const result = validateReaderValueAnswers(row.result);
      const matchesInput = row.input_sha256 !== null && input.matchesInputSha256(row.input_sha256);
      if (!answers.has(id) && matchesInput && row.unexpired && row.state === "assessed" && result.ok) {
        answers.set(id, { usefulness: result.value.usefulness.choice, relevance: result.value.relevance.choice });
      }
      return { matchesInput, unexpired: row.unexpired === true, activelyPinned: row.actively_pinned === true,
        state: row.state!, validResult: result.ok, ageMs };
    });
    outcomes.set(id, readerPostAssessmentAuditOutcome(observations, group.some(row => row.any_scoped)));
  }
  return { outcomes, answers };
}
