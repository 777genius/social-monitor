import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type * as PGliteModule from "@electric-sql/pglite";
import { Pool, type PoolClient } from "pg";
import { tenantId, workspaceId, type JsonObject } from "@social-monitor/shared-kernel";
import type { HnCohortAuditQuery } from "@social-monitor/summary/application/contracts/hn-cohort-audit";
import type { ReaderPostsSqlClient } from "@social-monitor/summary/adapters/persistence/prisma/prisma-reader-post-catalog";

export interface HnAuditTestDatabase {
  exec(sql: string): Promise<unknown>;
  query<T = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: T[] }>;
  transaction<T>(operation: (tx: HnAuditTestDatabase) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

async function database(): Promise<HnAuditTestDatabase> {
  const socket = process.env.HN_COHORT_TEST_SOCKET;
  if (socket === undefined) {
    const { PGlite } = process.getBuiltinModule("module").createRequire(__filename)("@electric-sql/pglite") as typeof PGliteModule;
    return new PGlite() as unknown as HnAuditTestDatabase;
  }
  // Explicit private local sandbox only, never a normal service connection URL.
  if (!socket.startsWith("/") || !socket.includes("TEST-hn-cohort-")) throw new Error("Invalid HN audit TEST socket");
  const pool = new Pool({ host: socket, port: Number(process.env.HN_COHORT_TEST_PORT ?? "55437"),
    user: "hn_cohort_test_admin", database: "postgres", max: 3 });
  const setup = await pool.connect(), schema = `hn_test_${randomUUID().replaceAll("-", "")}`;
  await setup.query(`CREATE SCHEMA ${schema}; SET search_path=${schema}`);
  const wrap = (connection: PoolClient): HnAuditTestDatabase => ({
    exec: sql => connection.query(sql),
    query: async <T>(sql: string, values?: unknown[]) => ({ rows: (await connection.query(sql, values)).rows as T[] }),
    transaction: async operation => {
      const current = await pool.connect();
      try {
        await current.query(`BEGIN ISOLATION LEVEL SERIALIZABLE; SET LOCAL search_path=${schema}`);
        const result = await operation(wrap(current));
        await current.query("COMMIT"); return result;
      } catch (error) { await current.query("ROLLBACK"); throw error; }
      finally { current.release(); }
    },
    close: async () => {
      await setup.query(`DROP SCHEMA ${schema} CASCADE; DROP ROLE hn_cohort_audit_reader`);
      setup.release(); await pool.end();
    },
  });
  await setup.query(`CREATE ROLE hn_cohort_audit_reader NOLOGIN NOSUPERUSER NOBYPASSRLS;
    GRANT USAGE ON SCHEMA ${schema} TO hn_cohort_audit_reader`);
  return wrap(setup);
}

export async function hnCohortAuditFixture() {
  const db = await database();
  const tenant = randomUUID(), workspace = randomUUID(), interest = randomUUID(), binding = randomUUID(), policy = randomUUID(), catalog = randomUUID();
  const statements: string[] = [];
  const query: HnCohortAuditQuery = { tenantId: tenantId(tenant), workspaceId: workspaceId(workspace), interestId: interest,
    sourceBindingId: binding, scanPolicyId: policy, startedAt: "2026-10-15T00:00:00Z", endedAt: "2026-10-16T00:00:00Z",
    expectedBindingConfigSha256: createHash("sha256").update('{"query": "Synthetic"}').digest("hex"),
    candidates: [{ externalId: "hn:42", publishedAt: "2026-10-15T12:00:00Z", observedExternalUrl: "https://example.test/story" }] };
  try {
    await db.exec(`CREATE TABLE tenants(id uuid PRIMARY KEY,deleted_at timestamptz);
      CREATE TABLE workspaces(id uuid PRIMARY KEY,tenant_id uuid,deleted_at timestamptz);
      CREATE TABLE interests(id uuid PRIMARY KEY,tenant_id uuid,workspace_id uuid,status text,deleted_at timestamptz);
      CREATE TABLE source_catalog_entries(id uuid PRIMARY KEY,provider_key text);
      CREATE TABLE source_bindings(id uuid PRIMARY KEY,tenant_id uuid,workspace_id uuid,interest_id uuid,source_catalog_entry_id uuid,status text,deleted_at timestamptz,config jsonb);
      CREATE TABLE scan_policies(id uuid PRIMARY KEY,tenant_id uuid,workspace_id uuid,source_binding_id uuid);
      CREATE TABLE source_items(id uuid PRIMARY KEY,tenant_id uuid,workspace_id uuid,source_binding_id uuid,provider_key text,provider_item_id text,canonical_url text,metadata jsonb,published_at timestamptz,
        UNIQUE(tenant_id,workspace_id,provider_key,provider_item_id));
      CREATE TABLE feed_items(id uuid PRIMARY KEY,tenant_id uuid,workspace_id uuid,interest_id uuid,source_item_id uuid,source_binding_id uuid,provider_key text,status text,dedupe_key text,
        UNIQUE(tenant_id,interest_id,dedupe_key));
      CREATE INDEX feed_source_lookup ON feed_items(tenant_id,workspace_id,interest_id,source_item_id,status);`);
    if (process.env.HN_COHORT_TEST_SOCKET === undefined) await db.exec("CREATE ROLE hn_cohort_audit_reader NOLOGIN NOSUPERUSER NOBYPASSRLS");
    const schema = (await db.query<{ schema: string }>("SELECT current_schema() AS schema")).rows[0]!.schema;
    assert.match(schema, /^(?:public|hn_test_[a-f0-9]+)$/u);
    await db.exec(`GRANT SELECT ON ALL TABLES IN SCHEMA ${schema} TO hn_cohort_audit_reader`);
    for (const table of ["interests", "source_bindings", "scan_policies", "source_items", "feed_items"]) {
      await db.exec(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY; ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
        CREATE POLICY scoped_reader ON ${table} FOR SELECT TO hn_cohort_audit_reader USING (
          tenant_id::text=current_setting('social_monitor.tenant_id',true) AND workspace_id::text=current_setting('social_monitor.workspace_id',true)
          AND current_setting('social_monitor.system_access',true)='false')`);
    }
    await db.query("INSERT INTO tenants VALUES($1,NULL)", [tenant]);
    await db.query("INSERT INTO workspaces VALUES($1,$2,NULL)", [workspace, tenant]);
    await db.query("INSERT INTO interests VALUES($1,$2,$3,'ENABLED',NULL)", [interest, tenant, workspace]);
    await db.query("INSERT INTO source_catalog_entries VALUES($1,'hacker-news')", [catalog]);
    await db.query("INSERT INTO source_bindings VALUES($1,$2,$3,$4,$5,'ENABLED',NULL,$6)", [binding, tenant, workspace, interest, catalog, '{"query":"Synthetic"}']);
    await db.query("INSERT INTO scan_policies VALUES($1,$2,$3,$4)", [policy, tenant, workspace, binding]);
    const client: ReaderPostsSqlClient = { $transaction: async (operation, options) => {
      assert.deepEqual(options, { isolationLevel: "Serializable", timeout: 10000, maxWait: 5000 });
      return db.transaction(async tx => {
        await tx.exec("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE; SET LOCAL ROLE hn_cohort_audit_reader");
        return operation({
          $executeRawUnsafe: async (sql, ...values) => { await tx.query(sql, values); return 0; },
          $queryRawUnsafe: async <T>(sql: string, ...values: unknown[]) => {
            statements.push(sql);
            const settings = (await tx.query<{ isolation: string; read_only: string; deferrable: string; role: string; system_access: string }>(
              `SELECT current_setting('transaction_isolation') AS isolation,current_setting('transaction_read_only') AS read_only,
                current_setting('transaction_deferrable') AS deferrable,current_user AS role,current_setting('social_monitor.system_access') AS system_access`)).rows[0];
            assert.equal(settings?.isolation, "serializable"); assert.equal(settings?.read_only, "on");
            assert.equal(settings?.deferrable, "on"); assert.equal(settings?.role, "hn_cohort_audit_reader");
            assert.equal(settings?.system_access, "false");
            return (await tx.query(sql, values)).rows as T;
          },
        });
      });
    } };
    const insertSource = async (patch: { externalId?: string; canonicalUrl?: string; sourceBindingId?: string; publishedAt?: string; metadata?: JsonObject;
      tenantId?: string; workspaceId?: string } = {}) => {
      const id = randomUUID();
      await db.query("INSERT INTO source_items VALUES($1,$2,$3,$4,'hacker-news',$5,$6,$7,$8)",
        [id, patch.tenantId ?? tenant, patch.workspaceId ?? workspace, patch.sourceBindingId ?? binding, patch.externalId ?? "hn:42",
          patch.canonicalUrl ?? "https://example.test/story", JSON.stringify(patch.metadata ?? {}), patch.publishedAt ?? "2026-10-15T12:00:00Z"]);
      return id;
    };
    const insertFeed = async (sourceId: string, patch: { dedupeKey?: string; providerKey?: string; sourceBindingId?: string; status?: string;
      tenantId?: string; workspaceId?: string; interestId?: string } = {}) => {
      await db.query("INSERT INTO feed_items VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)", [randomUUID(), patch.tenantId ?? tenant, patch.workspaceId ?? workspace,
        patch.interestId ?? interest, sourceId, patch.sourceBindingId ?? binding, patch.providerKey ?? "hacker-news", patch.status ?? "VISIBLE", patch.dedupeKey ?? "https://example.test/story"]);
    };
    return { db, client, query, statements, insertSource, insertFeed };
  } catch (error) { await db.close(); throw error; }
}
