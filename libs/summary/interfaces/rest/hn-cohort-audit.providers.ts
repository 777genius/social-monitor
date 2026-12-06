import type { Provider } from "@nestjs/common";
import { DomainError } from "@social-monitor/shared-kernel";
import { hnArchiveCanonicalUrl } from "@social-monitor/ingestion/domain/hn-archive-canonical-url";
import { sanitizeFetchedSourceUrl } from "@social-monitor/ingestion/features/execute-scan/scan-source-sanitization";
import { feedDedupeKeyForItem } from "@social-monitor/feed/adapters/persistence/feed-dedupe-key";
import { HnCohortProjectionIdentityAdapter } from "../../adapters/evidence/hn-cohort-projection-identity";
import { PrismaHnCohortAuditCatalog } from "../../adapters/persistence/prisma/prisma-hn-cohort-audit-catalog";
import type { ReaderPostsSqlClient } from "../../adapters/persistence/prisma/prisma-reader-post-catalog";
import { AuditHnCohortUseCase } from "../../features/audit-hn-cohort/audit-hn-cohort.use-case";
import { SUMMARY_PRISMA_CLIENT } from "./summary-provider-tokens";

export const hnCohortAuditProviders: readonly Provider[] = [{
  provide: AuditHnCohortUseCase,
  inject: [SUMMARY_PRISMA_CLIENT],
  useFactory: (client: ReaderPostsSqlClient | null) => new AuditHnCohortUseCase(client === null ? {
    audit: async () => { throw new DomainError("external.dependency_unavailable", "HN cohort audit is unavailable"); },
  } : new PrismaHnCohortAuditCatalog(client,
    new HnCohortProjectionIdentityAdapter(hnArchiveCanonicalUrl, sanitizeFetchedSourceUrl, feedDedupeKeyForItem))),
}];
