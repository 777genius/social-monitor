import type { ReaderPostWindow } from "./reader-post-catalog";
import type { ReaderPostAssessmentAuditReport } from "../../domain/reader-post-assessment-audit";

/** Exact selected-interest visible window; the same candidate/source-byte caps as browsing. */
export type ReaderPostAssessmentAuditWindow = ReaderPostWindow & { readonly interestId: string };

export interface ReaderPostAssessmentAuditCatalog {
  /** One scoped READ ONLY snapshot, aggregate output, no job/assessment writes. */
  audit(window: ReaderPostAssessmentAuditWindow): Promise<ReaderPostAssessmentAuditReport>;
}
