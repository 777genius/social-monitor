import assert from "node:assert/strict";
import { ReaderPostCurrentAssessmentIdentityAdapter } from "@social-monitor/relevance/infrastructure/reader-value/reader-post-current-assessment-identity.adapter";
import { ConservativeReaderValueInputBuilder } from "@social-monitor/relevance/infrastructure/reader-value/reader-value-input-builder";
import { readReaderValueCapture } from "@social-monitor/relevance/infrastructure/reader-value/reader-value-capture";
import type { ReaderValueScoringProvider } from "@social-monitor/relevance/infrastructure/reader-value/reader-value-provider-config";
import { SourceContentSafetyPolicy } from "@social-monitor/relevance/domain/source-content-safety";
import { PrismaReaderPostCatalog, type ReaderPostsSqlClient } from "@social-monitor/summary/adapters/persistence/prisma/prisma-reader-post-catalog";
import { catalogFixture } from "./reader-post-catalog";

/** Synthetic PostgreSQL/RLS SQL fixture. These isolated grants model a reader;
 * they do not qualify or alter any deployed role, native capability or model. */
export async function readerPostAuditFixture(provider: ReaderValueScoringProvider = "openrouter-systemone") {
  const safety = new SourceContentSafetyPolicy(), builder = new ConservativeReaderValueInputBuilder(safety, provider);
  const identity = new ReaderPostCurrentAssessmentIdentityAdapter(builder, provider);
  const base = await catalogFixture({ builder, identity, capture: readReaderValueCapture });
  try {
    await base.db.exec(`ALTER TABLE reader_value_assessments ADD COLUMN created_at timestamptz DEFAULT clock_timestamp();
      ALTER TABLE reader_value_assessments ADD COLUMN pinned_job_ids uuid[] NOT NULL DEFAULT '{}';
      CREATE TABLE reader_summary_jobs(id uuid,tenant_id uuid,workspace_id uuid,status text);
      CREATE ROLE assessment_audit_reader NOLOGIN NOSUPERUSER NOBYPASSRLS;
      GRANT SELECT ON ALL TABLES IN SCHEMA public TO assessment_audit_reader;`);
    for (const table of ["interests", "source_bindings", "source_items", "feed_items", "source_item_engagement_snapshots",
      "reader_value_assessments", "reader_summary_jobs"]) {
      await base.db.exec(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
        ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
        CREATE POLICY scoped_reader ON ${table} FOR SELECT TO assessment_audit_reader USING (
          tenant_id::text=current_setting('social_monitor.tenant_id',true) AND
          workspace_id::text=current_setting('social_monitor.workspace_id',true) AND
          current_setting('social_monitor.system_access',true)='false');`);
    }
    const transactionSettings: unknown[] = [];
    const client: ReaderPostsSqlClient = { $transaction: (operation, options) => {
      assert.deepEqual(options, { isolationLevel: "Serializable", timeout: 10000, maxWait: 5000 });
      return base.client.$transaction(async tx => {
        await tx.$executeRawUnsafe("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
        await tx.$executeRawUnsafe("SET LOCAL ROLE assessment_audit_reader");
        return operation({ ...tx, $queryRawUnsafe: async <T>(sql: string, ...values: unknown[]): Promise<T> => {
          const settings = await tx.$queryRawUnsafe<{ isolation: string; read_only: string; deferrable: string; system_access: string; role: string }[]>(
            `SELECT current_setting('transaction_isolation') AS isolation,
              current_setting('transaction_read_only') AS read_only,current_setting('transaction_deferrable') AS deferrable,
              current_setting('social_monitor.system_access') AS system_access,current_user AS role`);
          assert.equal(settings[0]?.isolation, "serializable");
          assert.equal(settings[0]?.read_only, "on");
          assert.equal(settings[0]?.deferrable, "on");
          assert.equal(settings[0]?.system_access, "false");
          assert.equal(settings[0]?.role, "assessment_audit_reader");
          transactionSettings.push(settings[0]);
          return tx.$queryRawUnsafe<T>(sql, ...values);
        } });
      }, options);
    } };
    return { ...base, client, identity, builder, transactionSettings,
      window: { ...base.window, interestId: base.interestId }, reader: new PrismaReaderPostCatalog(client, safety, identity) };
  } catch (error) { await base.db.close(); throw error; }
}
