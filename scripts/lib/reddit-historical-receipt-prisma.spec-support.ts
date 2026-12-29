import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import type { Pool } from 'pg';

/** Installs sandbox receipt functions into one disposable capture_test schema. */
export async function installSyntheticRedditReceipt(pool: Pool, schema: string, writer: string, owner: string,
  scope: { tenantId: string; workspaceId: string; sourceBindingId: string }, attempt: string) {
  if (!/^capture_test_[a-f0-9]{32}$/.test(schema) || !/^test_reddit_runtime_[a-f0-9]{32}$/.test(writer) ||
      !/^test_reddit_receipt_[a-f0-9]{32}$/.test(owner)) throw new Error('Unexpected synthetic receipt identity');
  const text = readFileSync(join(process.cwd(), 'ops/reddit-history-candidate/sandbox-receipt.sql'), 'utf8');
  const extract = (start: string, end: string) => {
    const from = text.indexOf(start), until = text.indexOf(end, from);
    if (from < 0 || until < 0 || text.indexOf(start, from + 1) !== -1) throw new Error('Unexpected receipt fixture shape');
    return text.slice(from, until + end.length).replaceAll('receipt_fixture', schema).replaceAll('data_fixture', schema);
  };
  await pool.query(`CREATE ROLE "${owner}" NOLOGIN NOBYPASSRLS;
    GRANT USAGE, CREATE ON SCHEMA "${schema}" TO "${owner}";
    GRANT SELECT ON "${schema}".source_items,"${schema}".feed_items TO "${owner}";
    CREATE TABLE "${schema}".admissions (attempt_id uuid PRIMARY KEY,writer_oid oid NOT NULL UNIQUE,
      tenant_id uuid NOT NULL,workspace_id uuid NOT NULL,binding_id uuid NOT NULL,day date NOT NULL);
    CREATE TABLE "${schema}".events (attempt_id uuid NOT NULL REFERENCES "${schema}".admissions(attempt_id),
      kind text NOT NULL CHECK (kind IN ('source','feed')),item_id uuid NOT NULL,source_item_id uuid,
      transaction_id bigint NOT NULL,PRIMARY KEY (attempt_id,kind,item_id));
    ALTER TABLE "${schema}".admissions OWNER TO "${owner}";
    ALTER TABLE "${schema}".events OWNER TO "${owner}"`);
  await pool.query(extract('CREATE FUNCTION receipt_fixture.capture()', 'REVOKE ALL ON FUNCTION receipt_fixture.capture() FROM PUBLIC;'));
  await pool.query(extract('CREATE FUNCTION receipt_fixture.prove(', 'REVOKE ALL ON FUNCTION receipt_fixture.prove(uuid,integer,integer) FROM PUBLIC;'));
  await pool.query(`ALTER FUNCTION "${schema}".capture() OWNER TO "${owner}";
    ALTER FUNCTION "${schema}".prove(uuid,integer,integer) OWNER TO "${owner}";
    REVOKE CREATE ON SCHEMA "${schema}" FROM "${owner}";
    CREATE TRIGGER source_receipt BEFORE INSERT OR UPDATE OR DELETE ON "${schema}".source_items
      FOR EACH ROW EXECUTE FUNCTION "${schema}".capture();
    CREATE TRIGGER feed_receipt BEFORE INSERT OR UPDATE OR DELETE ON "${schema}".feed_items
      FOR EACH ROW EXECUTE FUNCTION "${schema}".capture()`);
  await pool.query(`INSERT INTO "${schema}".admissions SELECT $1,oid,$2,$3,$4,'2026-12-19'
    FROM pg_roles WHERE rolname=$5`, [attempt, scope.tenantId, scope.workspaceId, scope.sourceBindingId, writer]);
  return async (source: number, feed: number, workspace = scope.workspaceId) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL ROLE "${owner}"`);
      await client.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true)",
        [scope.tenantId, workspace]);
      const result = await client.query(`SELECT "${schema}".prove($1,$2,$3) AS proved`, [attempt, source, feed]);
      return result.rows[0]?.proved as boolean | undefined;
    } finally { await client.query('ROLLBACK'); client.release(); }
  };
}

/** Exercises the shell terminal guard against the real synthetic PostgreSQL receipt. */
export function verifySyntheticTerminalReceipt(path: string, url: string, schema: string, owner: string,
  scope: { tenantId: string; workspaceId: string; sourceBindingId: string }): number | null {
  const script = `reddit_receipt_verify() { "$FIXTURE_NODE" scripts/lib/reddit-historical-receipt-query.fixture.mjs "$@"; }
    source ops/reddit-history-candidate/partial-artifact.sh
    source ops/reddit-history-candidate/terminal-proof.sh
    reddit_best_effort_scoped_proof "$1" 2026-12-19`;
  return spawnSync('bash', ['-c', script, '_', path], { env: { ...process.env, FIXTURE_NODE: process.execPath,
    FIXTURE_URL: url, FIXTURE_SCHEMA: schema, FIXTURE_OWNER: owner, FIXTURE_TENANT: scope.tenantId,
    FIXTURE_WORKSPACE: scope.workspaceId, FIXTURE_BINDING: scope.sourceBindingId } }).status;
}
