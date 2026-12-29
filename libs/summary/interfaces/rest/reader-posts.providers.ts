import { READER_VALUE_SCORING_PROVIDER } from "@social-monitor/relevance/interfaces/rest/reader-value-scoring-provider-tokens";
import type { ReaderValueScoringProvider } from "@social-monitor/relevance/infrastructure/reader-value/reader-value-provider-config";
import { ConservativeReaderValueInputBuilder } from "@social-monitor/relevance/infrastructure/reader-value/reader-value-input-builder";
import { ReaderPostCurrentAssessmentIdentityAdapter } from "@social-monitor/relevance/infrastructure/reader-value/reader-post-current-assessment-identity.adapter";
import { DomainError, SystemClock } from "@social-monitor/shared-kernel";
import type { Provider } from "@nestjs/common";
import { SourceContentSafetyPolicy } from "@social-monitor/relevance/domain/source-content-safety";
import { PrismaReaderPostCatalog, type ReaderPostsSqlClient } from "../../adapters/persistence/prisma/prisma-reader-post-catalog";
import type { PrismaSummaryClient } from "../../adapters/persistence/prisma/prisma-summary-client";
import { ListReaderPostsUseCase } from "../../features/list-reader-posts/list-reader-posts.use-case";
import { AuditReaderPostAssessmentsUseCase } from "../../features/audit-reader-post-assessments/audit-reader-post-assessments.use-case";
import type { ReaderPostCatalog } from "../../application/contracts/reader-post-catalog";
import type { ReaderPostAssessmentAuditCatalog } from "../../application/contracts/reader-post-assessment-audit";
import { SUMMARY_PRISMA_CLIENT } from "./summary-provider-tokens";

const READER_POST_CATALOG = Symbol("READER_POST_CATALOG");
type Catalog = ReaderPostCatalog & ReaderPostAssessmentAuditCatalog;

export const readerPostsProviders: readonly Provider[] = [{
  provide: READER_POST_CATALOG,
  inject: [SUMMARY_PRISMA_CLIENT, READER_VALUE_SCORING_PROVIDER],
  useFactory: (client: PrismaSummaryClient | null, provider: ReaderValueScoringProvider): Catalog =>
    client === null ? { read: async () => [], audit: async () => {
      throw new DomainError("external.dependency_unavailable", "Assessment audit is unavailable");
    } } : new PrismaReaderPostCatalog(
      client as unknown as ReaderPostsSqlClient, new SourceContentSafetyPolicy(),
      new ReaderPostCurrentAssessmentIdentityAdapter(
        new ConservativeReaderValueInputBuilder(new SourceContentSafetyPolicy(), provider), provider)),
}, {
  provide: ListReaderPostsUseCase, inject: [READER_POST_CATALOG],
  useFactory: (catalog: Catalog) => new ListReaderPostsUseCase(catalog, new SystemClock()),
}, {
  provide: AuditReaderPostAssessmentsUseCase, inject: [READER_POST_CATALOG],
  useFactory: (catalog: Catalog) => new AuditReaderPostAssessmentsUseCase(catalog),
}];
