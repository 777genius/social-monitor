import { DomainError, err, ok, type Result } from "@social-monitor/shared-kernel";
import type { ReaderPostAssessmentAuditCatalog, ReaderPostAssessmentAuditWindow } from
  "../../application/contracts/reader-post-assessment-audit";
import type { ReaderPostAssessmentAuditReport } from "../../domain/reader-post-assessment-audit";

export class AuditReaderPostAssessmentsUseCase {
  constructor(private readonly catalog: ReaderPostAssessmentAuditCatalog) {}

  async execute(window: ReaderPostAssessmentAuditWindow): Promise<Result<ReaderPostAssessmentAuditReport, DomainError>> {
    if (![window.tenantId, window.workspaceId, window.interestId].every(value =>
      typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(value)) ||
        !Number.isFinite(window.startedAt.getTime()) || !Number.isFinite(window.endedAt.getTime()) ||
        window.startedAt >= window.endedAt ||
        window.endedAt.getTime() - window.startedAt.getTime() > 32 * 86400000) {
      return err(new DomainError("validation.failed", "Invalid assessment audit window"));
    }
    const snapshot = Object.freeze({ tenantId: window.tenantId, workspaceId: window.workspaceId, interestId: window.interestId,
      startedAt: new Date(window.startedAt.getTime()), endedAt: new Date(window.endedAt.getTime()) });
    try { return ok(await this.catalog.audit(snapshot)); }
    catch (error) {
      if (error instanceof DomainError) return err(error);
      return err(new DomainError("external.dependency_unavailable", "Assessment audit is unavailable"));
    }
  }
}
