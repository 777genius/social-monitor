import { randomUUID } from 'node:crypto';
import { Client } from 'pg';

type Scope = { tenant: string; workspace: string; templateBinding: string; unaffectedBinding: string };

/** Only runs inside the caller's verified, disposable PostgreSQL cluster. */
export async function checkBoundJobGeneration(admin: Client, databaseUrl: string, scope: Scope): Promise<void> {
  const role = 'source_worker_stale_job_fixture', binding = randomUUID(), job = randomUUID(), admission = randomUUID();
  const policy = randomUUID(), replacementPolicy = randomUUID();
  await admin.query('INSERT INTO source_bindings(id,tenant_id,workspace_id,interest_id,source_catalog_entry_id,capability_profile_version,status,config,updated_at) '
    + "SELECT $1,tenant_id,workspace_id,interest_id,source_catalog_entry_id,capability_profile_version,'ENABLED','{}',now() FROM source_bindings WHERE id=$2",
  [binding, scope.templateBinding]);
  await admin.query('INSERT INTO scan_policies(id,tenant_id,workspace_id,source_binding_id,interval_seconds,freshness_seconds,retry_budget,next_run_at,updated_at) '
    + 'VALUES($1,$2,$3,$4,3600,3600,0,now(),now())', [policy, scope.tenant, scope.workspace, binding]);
  const insertJob = () => admin.query('INSERT INTO scan_jobs(id,tenant_id,workspace_id,source_binding_id,scan_policy_id,status,idempotency_key,requested_at,updated_at) '
    + "VALUES($1,$2,$3,$4,$5,'ENQUEUED',$6,now(),now())", [job, scope.tenant, scope.workspace, binding, policy, `generation-${job}`]);
  await insertJob();
  await admin.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOBYPASSRLS`);
  await admin.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
  await admin.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON source_scan_admissions TO ${role}`);
  await admin.query(`GRANT EXECUTE ON FUNCTION public.source_scan_scope_matches(uuid,uuid,uuid,text),public.source_expected_admission_id(uuid,uuid,uuid,text,uuid) TO ${role}`);
  await admin.query('INSERT INTO source_scan_role_scopes(role_oid,role_name,tenant_id,workspace_id,source_binding_id,provider_key,bound_scan_job_id,bound_admission_id) '
    + "SELECT oid::bigint,rolname,$1,$2,$3,'fake-source',$4,$5 FROM pg_roles WHERE rolname=$6",
  [scope.tenant, scope.workspace, binding, job, admission, role]);
  await admin.query('UPDATE source_scan_role_scopes SET active=true WHERE role_name=$1', [role]);
  const roleUrl = new URL(databaseUrl); roleUrl.username = role;
  const stale = new Client({ connectionString: roleUrl.toString() });
  const otherUrl = new URL(databaseUrl); otherUrl.username = 'source_worker_fixture_b';
  const other = new Client({ connectionString: otherUrl.toString() });
  await stale.connect(); await other.connect();
  const begin = async (client: Client) => {
    await client.query('BEGIN');
    await client.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true)", [scope.tenant, scope.workspace]);
  };
  const expected = () => stale.query('SELECT public.source_expected_admission_id($1,$2,$3,$4,$5) AS id',
    [scope.tenant, scope.workspace, binding, 'fake-source', job]);
  const generation = async () => (await admin.query<{ epoch: string }>('SELECT source_attempt_epoch::text AS epoch FROM scan_jobs WHERE id=$1', [job])).rows[0]!.epoch;
  try {
    const initial = await generation();
    // An accepted worker transaction holds the job generation stable until it
    // finishes. Cancellation must wait, while a different source stays usable.
    await begin(stale); expect((await expected()).rows).toEqual([{ id: admission }]);
    await admin.query('BEGIN');
    await admin.query("SET LOCAL lock_timeout = '250ms'");
    await expect(admin.query("UPDATE scan_jobs SET status='CANCELLED' WHERE id=$1", [job]))
      .rejects.toMatchObject({ code: '55P03' });
    await admin.query('ROLLBACK');
    await begin(other);
    expect((await other.query('SELECT public.source_scan_scope_matches($1,$2,$3,$4) AS allowed',
      [scope.tenant, scope.workspace, scope.unaffectedBinding, 'fake-source'])).rows).toEqual([{ allowed: true }]);
    await other.query('ROLLBACK');
    await stale.query('ROLLBACK');
    await expect(admin.query('UPDATE scan_jobs SET source_attempt_epoch=gen_random_uuid() WHERE id=$1', [job]))
      .rejects.toMatchObject({ code: '23514' });
    await admin.query("UPDATE scan_jobs SET status='CANCELLED' WHERE id=$1", [job]);
    const cancelled = await generation(); expect(cancelled).not.toBe(initial);
    await begin(stale); await expect(expected()).rejects.toMatchObject({ code: '42501' }); await stale.query('ROLLBACK');
    await admin.query("UPDATE scan_jobs SET status='ENQUEUED' WHERE id=$1", [job]);
    const restored = await generation(); expect(restored).not.toBe(cancelled); expect(restored).not.toBe(initial);
    await begin(stale);
    await expect(stale.query('INSERT INTO source_scan_admissions(id,tenant_id,workspace_id,source_binding_id,provider_key,scan_job_id,acquired_at) '
      + "VALUES($1,$2,$3,$4,'fake-source',$5,now())", [admission, scope.tenant, scope.workspace, binding, job]))
      .rejects.toMatchObject({ code: '42501' });
    await stale.query('ROLLBACK');
    await admin.query('UPDATE scan_jobs SET scan_policy_id=$2 WHERE id=$1', [job, replacementPolicy]);
    const changed = await generation(); expect(changed).not.toBe(restored);
    await admin.query('UPDATE scan_jobs SET scan_policy_id=$2 WHERE id=$1', [job, policy]);
    expect(await generation()).not.toBe(initial);
    await admin.query('DELETE FROM scan_jobs WHERE id=$1', [job]);
    await insertJob();
    expect(await generation()).not.toBe(initial);
    await begin(stale); await expect(expected()).rejects.toMatchObject({ code: '42501' }); await stale.query('ROLLBACK');
    await begin(other);
    expect((await other.query('SELECT public.source_scan_scope_matches($1,$2,$3,$4) AS allowed',
      [scope.tenant, scope.workspace, scope.unaffectedBinding, 'fake-source'])).rows).toEqual([{ allowed: true }]);
    await other.query('ROLLBACK');
  } finally {
    await stale.end(); await other.end();
    await admin.query('UPDATE source_scan_role_scopes SET active=false WHERE role_name=$1 AND active', [role]);
    await admin.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
  }
}
