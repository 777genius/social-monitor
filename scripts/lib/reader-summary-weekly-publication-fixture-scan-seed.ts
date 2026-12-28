import { Client, type PoolClient } from "pg";
import { readerSummaryPublicationFixtureScope } from "./reader-summary-publication-postgres-fixture-scope";
import { assertPostgres18PsqlTransportConfiguration } from "../reader-summary-publication-postgres18-regression";

export type VerifiedGitHubScanFixture = Readonly<{
  tenantId: string;
  workspaceId: string;
  sourceBindingId: string;
  scanJobId: string;
  scanPolicyId: string;
  requestedAt: string;
  completedAt: string;
  executionMetadata: Readonly<Record<string, unknown>>;
}>;

type FixtureConnection = Pick<Client, "connect" | "end" | "query">;
type FixtureContext = Readonly<{ adminDatabaseUrl: string; databaseName: string }>;
type Identity = { database: string; pid: number; login: string; role: string; host: string | null; port: number | null };

/** Seed a historical scan using a fresh connection from the disposable publication harness. */
export async function seedVerifiedGitHubScanFixture(
  runtime: PoolClient, context: FixtureContext, fixture: VerifiedGitHubScanFixture,
  createClient: (connectionString: string, port: number) => FixtureConnection = (connectionString, port) =>
    new Client({ connectionString, port, connectionTimeoutMillis: 5000, statement_timeout: 20000,
      options: "-c search_path=pg_catalog,public" }),
): Promise<void> {
  if (fixture.tenantId !== readerSummaryPublicationFixtureScope.tenantId ||
      fixture.workspaceId !== readerSummaryPublicationFixtureScope.workspaceId) {
    throw new Error("Publication scan fixture requires the synthetic scope");
  }
  const suffix = context.databaseName.match(/^reader_summary_publication_test_([0-9a-f]{20})$/)?.[1];
  let url: URL;
  try { url = new URL(context.adminDatabaseUrl); } catch { throw new Error("Invalid publication fixture URL"); }
  const parameters = [...url.searchParams.entries()];
  const socketMode = parameters.length === 1 && parameters[0]?.[0] === "host";
  if (!suffix || url.protocol !== "postgresql:" || !["localhost", "127.0.0.1"].includes(url.hostname) ||
      url.hash !== "" || (parameters.length > 0 && !socketMode) ||
      decodeURIComponent(url.pathname.slice(1)) !== context.databaseName ||
      decodeURIComponent(url.username) !== `social_monitor_publication_admin_${suffix}`) {
    throw new Error("Publication scan fixture requires its local disposable database context");
  }
  assertPostgres18PsqlTransportConfiguration(context.adminDatabaseUrl, `social_monitor_publication_test_${suffix}`);
  const identitySql = "SELECT current_database() AS database, pg_backend_pid() AS pid, session_user::text AS login, " +
    "current_user::text AS role, inet_server_addr()::text AS host, inet_server_port() AS port";
  const runtimeIdentity = (await runtime.query<Identity>(identitySql)).rows[0];
  if (!runtimeIdentity || runtimeIdentity.database !== context.databaseName ||
      runtimeIdentity.login !== `social_monitor_publication_test_${suffix}` || runtimeIdentity.role !== runtimeIdentity.login) {
    throw new Error("Publication scan fixture runtime identity mismatch");
  }
  const expectedPort = Number(url.port || "5432");
  const admin = createClient(context.adminDatabaseUrl, expectedPort);
  let failed = false;
  let failure: unknown;
  try {
    await admin.connect();
    const adminIdentity = (await admin.query<Identity>(identitySql)).rows[0];
    if (!adminIdentity || adminIdentity.database !== context.databaseName || adminIdentity.pid === runtimeIdentity.pid ||
        adminIdentity.login !== `social_monitor_publication_admin_${suffix}` || adminIdentity.role !== adminIdentity.login ||
        adminIdentity.host !== runtimeIdentity.host || adminIdentity.port !== runtimeIdentity.port ||
        (socketMode ? adminIdentity.host !== null || adminIdentity.port !== null :
          !["127.0.0.1", "127.0.0.1/32", "::1", "::1/128"].includes(adminIdentity.host ?? "") || adminIdentity.port !== expectedPort)) {
      throw new Error("Publication scan fixture admin identity mismatch");
    }
    await admin.query("BEGIN");
    try {
      await admin.query('SET LOCAL ROLE "social_monitor_public_schema_owner"');
      await admin.query("SELECT set_config('social_monitor.tenant_id',$1,true), set_config('social_monitor.workspace_id',$2,true)",
        [fixture.tenantId, fixture.workspaceId]);
      const binding = await admin.query<{ id: string }>(
        "SELECT b.id::text FROM source_bindings b JOIN source_catalog_entries c ON c.id=b.source_catalog_entry_id " +
          "WHERE b.id=$1 AND b.tenant_id=$2 AND b.workspace_id=$3 AND c.provider_key='github-trending-page'",
        [fixture.sourceBindingId, fixture.tenantId, fixture.workspaceId],
      );
      if (binding.rows.length !== 1) throw new Error("Synthetic source binding is not committed or not visible");
      await admin.query(
        `INSERT INTO scan_policies (id,tenant_id,workspace_id,source_binding_id,interval_seconds,
           freshness_seconds,retry_budget,next_run_at,updated_at)
         VALUES ($1,$2,$3,$4,3600,3600,0,$5,$5)`,
        [fixture.scanPolicyId, fixture.tenantId, fixture.workspaceId, fixture.sourceBindingId, fixture.requestedAt],
      );
      await admin.query(
        `INSERT INTO scan_jobs (id,tenant_id,workspace_id,source_binding_id,scan_policy_id,
           status,idempotency_key,requested_at,completed_at,execution_metadata,created_at,updated_at)
         VALUES ($1,$2,$3,$4,$5,'SUCCEEDED',$6,$7,$8,$9::jsonb,$7,$8)`,
        [fixture.scanJobId, fixture.tenantId, fixture.workspaceId, fixture.sourceBindingId, fixture.scanPolicyId,
          `publication-github-scan:${fixture.scanJobId}`, fixture.requestedAt, fixture.completedAt,
          JSON.stringify(fixture.executionMetadata)],
      );
      await admin.query("COMMIT");
    } catch (error) {
      try { await admin.query("ROLLBACK"); } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "Synthetic scan fixture rollback failed");
      }
      throw error;
    }
  } catch (error) {
    failed = true;
    failure = error;
  }
  try { await admin.end(); } catch (error) {
    failure = failed ? new AggregateError([failure, error], "Synthetic scan fixture connection cleanup failed") : error;
    failed = true;
  }
  if (failed) throw failure;
}
