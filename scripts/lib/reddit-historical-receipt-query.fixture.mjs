/* Synthetic PostgreSQL bridge used only by the local receipt integration test. */
import process from 'node:process';
import { URL } from 'node:url';
import pg from 'pg';
const { Client } = pg;
const [attempt, day, source, feed] = process.argv.slice(2);
const { FIXTURE_URL: url, FIXTURE_SCHEMA: schema, FIXTURE_OWNER: owner,
  FIXTURE_TENANT: tenant, FIXTURE_WORKSPACE: workspace, FIXTURE_BINDING: binding } = process.env;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
async function main() {
  const target = new URL(url);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(target.hostname) || !/test|sandbox/.test(target.pathname) ||
      !/^capture_test_[a-f0-9]{32}$/.test(schema) || !/^test_reddit_receipt_[a-f0-9]{32}$/.test(owner) ||
      ![attempt, tenant, workspace, binding].every(value => uuid.test(value)) ||
      !/^2026-12-(19|2[0-6])$/.test(day) || !/^(0|[1-9][0-9]{0,11})$/.test(source) ||
      !/^(0|[1-9][0-9]{0,11})$/.test(feed)) throw new Error('invalid synthetic receipt request');
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE "${owner}"`);
    await client.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true)", [tenant,workspace]);
    const result = await client.query(`SELECT "${schema}".prove($1,$6,$7) AS proved FROM "${schema}".admissions a
      WHERE a.attempt_id=$1 AND a.day=$2::date AND a.tenant_id=$3 AND a.workspace_id=$4 AND a.binding_id=$5`,
    [attempt,day,tenant,workspace,binding,source,feed]);
    if (result.rows.length !== 1 || result.rows[0].proved !== true) throw new Error('synthetic receipt rejected');
    process.stdout.write('verified');
  } finally { await client.query('ROLLBACK'); await client.end(); }
}
main().catch(() => { process.exitCode = 1; });
