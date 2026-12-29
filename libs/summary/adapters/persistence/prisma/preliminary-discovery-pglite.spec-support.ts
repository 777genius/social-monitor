import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";

import { PrismaPreliminaryPublicationDiscoveryCandidates } from "./prisma-preliminary-publication-discovery-candidates";
import type { PreliminaryPreviewSqlClient } from "./prisma-preliminary-summary-preview-sources";

const id = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;

/** Disposable SQL fixture only. Grants model the existing reader role and
 * never alter production databases or capabilities. */
async function checkScopedDiscoverySql(): Promise<void> {
  const db = new PGlite();
  try {
    await db.exec(`CREATE TABLE tenants(id uuid PRIMARY KEY, deleted_at timestamptz);
      CREATE TABLE workspaces(id uuid PRIMARY KEY, tenant_id uuid NOT NULL, deleted_at timestamptz);
      CREATE TABLE interests(id uuid PRIMARY KEY, tenant_id uuid NOT NULL, workspace_id uuid NOT NULL,
        status text NOT NULL, deleted_at timestamptz, name text, query text);
      CREATE ROLE discovery_reader NOLOGIN NOSUPERUSER NOBYPASSRLS;
      GRANT SELECT ON tenants,workspaces,interests TO discovery_reader;
      ALTER TABLE interests ENABLE ROW LEVEL SECURITY;
      ALTER TABLE interests FORCE ROW LEVEL SECURITY;
      CREATE POLICY scoped_interests ON interests FOR SELECT TO discovery_reader USING (
        tenant_id::text=current_setting('social_monitor.tenant_id',true) AND
        workspace_id::text=current_setting('social_monitor.workspace_id',true));`);
    await db.query("INSERT INTO tenants(id) VALUES($1),($2)", [id(1), id(10)]);
    await db.query("INSERT INTO workspaces(id,tenant_id) VALUES($1,$2),($3,$2),($4,$5)", [id(2), id(1), id(9), id(11), id(10)]);
    const add = async (n: number, tenant = id(1), workspace = id(2), status = "ENABLED", deleted = false) =>
      db.query(`INSERT INTO interests(id,tenant_id,workspace_id,status,deleted_at,name,query)
        VALUES($1,$2,$3,$4,$5,'private name','private query')`, [id(n), tenant, workspace, status, deleted ? "2026-01-01" : null]);
    await add(3);
    await add(4, id(1), id(2), "ARCHIVED");
    await add(5, id(1), id(2), "ENABLED", true);
    await add(6, id(1), id(9));
    await add(7, id(10), id(11));
    const statements: string[] = [];
    const client: PreliminaryPreviewSqlClient = { $transaction: async (work, options) => {
      assert.equal(options.isolationLevel, "Serializable");
      await db.exec("BEGIN ISOLATION LEVEL SERIALIZABLE");
      try {
        const tx = {
          $executeRawUnsafe: async (sql: string, ...values: unknown[]): Promise<number> => {
            statements.push(sql);
            await db.query(sql, values);
            return 0;
          },
          $queryRawUnsafe: async <T>(sql: string, ...values: unknown[]): Promise<T> => {
            statements.push(sql);
            const settings = await db.query<{ read_only: string; deferrable: string; isolation: string }>(
              "SELECT current_setting('transaction_read_only') AS read_only, current_setting('transaction_deferrable') AS deferrable, current_setting('transaction_isolation') AS isolation");
            assert.deepEqual(settings.rows[0], { read_only: "on", deferrable: "on", isolation: "serializable" });
            return (await db.query(sql, values)).rows as T;
          },
        };
        const result = await work(tx);
        await db.exec("COMMIT");
        return result;
      } catch (error) { await db.exec("ROLLBACK"); throw error; }
    } };
    const reader = new PrismaPreliminaryPublicationDiscoveryCandidates(client);
    const scope = { tenantId: id(1), workspaceId: id(2) };
    await db.exec("SET ROLE discovery_reader");
    assert.deepEqual(await reader.read(scope), { status: "available", interestIds: [id(3)] });
    assert.equal(statements[0], "SET TRANSACTION READ ONLY, DEFERRABLE");
    assert(statements.every(sql => !/FOR\s+(UPDATE|SHARE)|\b(INSERT|UPDATE|DELETE)\b/iu.test(sql)));
    await db.exec("RESET ROLE");
    await db.query("UPDATE workspaces SET deleted_at='2026-01-01' WHERE id=$1", [id(2)]);
    await db.exec("SET ROLE discovery_reader");
    assert.deepEqual(await reader.read(scope), { status: "available", interestIds: [] });
    await db.exec("RESET ROLE");
    await db.query("UPDATE workspaces SET deleted_at=NULL WHERE id=$1", [id(2)]);
    await db.query("UPDATE tenants SET deleted_at='2026-01-01' WHERE id=$1", [id(1)]);
    await db.exec("SET ROLE discovery_reader");
    assert.deepEqual(await reader.read(scope), { status: "available", interestIds: [] });
    await db.exec("RESET ROLE");
    await db.query("UPDATE tenants SET deleted_at=NULL WHERE id=$1", [id(1)]);
    for (let n = 20; n < 45; n += 1) await add(n);
    await db.exec("SET ROLE discovery_reader");
    const bounded = await reader.read(scope);
    assert(bounded.status === "available");
    assert.equal(bounded.interestIds.length, 21);
    assert.deepEqual(bounded.interestIds, [id(3), ...Array.from({ length: 20 }, (_, n) => id(n + 20))]);
    process.stdout.write("Scoped discovery PostgreSQL SQL OK");
  } finally { await db.close(); }
}

if (require.main === module) {
  void checkScopedDiscoverySql().catch((error: unknown) => {
    process.stderr.write(error instanceof Error ? error.message : "Discovery SQL fixture failed");
    process.exitCode = 1;
  });
}
