import { randomUUID } from 'node:crypto';
import { Client } from 'pg';

type Scope = { tenant: string; workspace: string; interest: string; templateBinding: string };

/** The caller has already checked the private synthetic database identity. */
export async function checkJobBoundSourceRole(admin: Client, databaseUrl: string, scope: Scope): Promise<void> {
  const role = 'source_worker_job_bound_fixture', binding = randomUUID(), job = randomUUID(), source = randomUUID();
  const secondJob = randomUUID(), admission = randomUUID(), policy = randomUUID();
  await admin.query('INSERT INTO source_bindings(id,tenant_id,workspace_id,interest_id,source_catalog_entry_id,capability_profile_version,status,config,updated_at) '
    + "SELECT $1,tenant_id,workspace_id,interest_id,source_catalog_entry_id,capability_profile_version,'ENABLED','{}',now() FROM source_bindings WHERE id=$2",
  [binding, scope.templateBinding]);
  await admin.query('INSERT INTO scan_policies(id,tenant_id,workspace_id,source_binding_id,interval_seconds,freshness_seconds,retry_budget,next_run_at,updated_at) '
    + 'VALUES($1,$2,$3,$4,3600,3600,0,now(),now())', [policy, scope.tenant, scope.workspace, binding]);
  await admin.query('INSERT INTO scan_jobs(id,tenant_id,workspace_id,source_binding_id,scan_policy_id,status,idempotency_key,requested_at,updated_at) '
    + "VALUES($1,$2,$3,$4,$5,'ENQUEUED',$6,now(),now())", [job, scope.tenant, scope.workspace, binding, policy, `job-bound-${job}`]);
  const unsafeRole = 'source_test_unsafe_principal';
  await admin.query(`CREATE ROLE ${unsafeRole} LOGIN NOINHERIT BYPASSRLS`);
  try {
    await expect(admin.query('INSERT INTO source_scan_role_scopes(role_oid,role_name,tenant_id,workspace_id,source_binding_id,provider_key,bound_scan_job_id,bound_admission_id) '
      + "SELECT oid::bigint,rolname,$1,$2,$3,'fake-source',$4,$5 FROM pg_roles WHERE rolname=$6",
    [scope.tenant, scope.workspace, binding, job, admission, unsafeRole])).rejects.toMatchObject({ code: '23514', message: 'source role principal is unsafe' });
  } finally { await admin.query(`DROP ROLE ${unsafeRole}`); }
  await admin.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOBYPASSRLS`);
  await admin.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
  await admin.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON source_scan_admissions,source_items,feed_items TO ${role}`);
  await admin.query(`GRANT EXECUTE ON FUNCTION public.source_scan_scope_matches(uuid,uuid,uuid,text),public.source_expected_admission_id(uuid,uuid,uuid,text,uuid) TO ${role}`);
  await admin.query('INSERT INTO source_scan_role_scopes(role_oid,role_name,tenant_id,workspace_id,source_binding_id,provider_key,bound_scan_job_id,bound_admission_id) '
    + "SELECT oid::bigint,rolname,$1,$2,$3,'fake-source',$4,$5 FROM pg_roles WHERE rolname=$6",
  [scope.tenant, scope.workspace, binding, job, admission, role]);
  await admin.query('UPDATE source_scan_role_scopes SET active=true WHERE role_name=$1', [role]);
  await admin.query('INSERT INTO source_items(id,tenant_id,workspace_id,source_binding_id,provider_key,provider_item_id,canonical_url,title,body,published_at,content_hash,observed_at,metadata) '
    + "VALUES($1,$2,$3,$4,'fake-source','job-bound-fixture','https://example.test/job-bound','Original','Fixture',now(),'fixture',now(),'{}')",
  [source, scope.tenant, scope.workspace, binding]);
  const url = new URL(databaseUrl); url.username = role;
  const stale = new Client({ connectionString: url.toString() });
  const closer = new Client({ connectionString: databaseUrl });
  await stale.connect(); await closer.connect();
  let staleClosed = false;
  const member = 'source_test_recreated_member';
  let memberCreated = false;
  const begin = async () => {
    await stale.query('BEGIN');
    await stale.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true)", [scope.tenant, scope.workspace]);
  };
  const insert = (id: string, scanJobId: string) => stale.query('INSERT INTO source_scan_admissions(id,tenant_id,workspace_id,source_binding_id,provider_key,scan_job_id,acquired_at) '
    + "VALUES($1,$2,$3,$4,'fake-source',$5,now())", [id, scope.tenant, scope.workspace, binding, scanJobId]);
  try {
    await expect(admin.query('UPDATE source_scan_role_scopes SET bound_scan_job_id=$2 WHERE role_name=$1', [role, secondJob]))
      .rejects.toMatchObject({ code: '23514' });
    await begin();
    expect((await stale.query('SELECT id FROM source_items WHERE id=$1', [source])).rowCount).toBe(0);
    expect((await stale.query('SELECT public.source_expected_admission_id($1,$2,$3,$4,$5) AS id',
      [scope.tenant, scope.workspace, binding, 'fake-source', job])).rows).toEqual([{ id: admission }]);
    await stale.query('SAVEPOINT wrong_admission');
    await expect(insert(randomUUID(), job)).rejects.toMatchObject({ code: '42501' });
    await stale.query('ROLLBACK TO SAVEPOINT wrong_admission');
    await stale.query('SAVEPOINT wrong_job');
    await expect(insert(randomUUID(), secondJob)).rejects.toMatchObject({ code: '42501' });
    await stale.query('ROLLBACK TO SAVEPOINT wrong_job');
    await insert(admission, job);
    await stale.query('COMMIT');
    // LOGIN changes do not terminate existing sessions; the RLS fence must
    // deny that still-open session until the original principal is restored.
    await admin.query(`ALTER ROLE ${role} NOLOGIN`);
    await begin();
    expect((await stale.query('SELECT id FROM source_items WHERE id=$1', [source])).rowCount).toBe(0);
    await stale.query('ROLLBACK');
    await admin.query(`ALTER ROLE ${role} LOGIN`);
    const nestedRole = 'source_test_nested_role';
    await admin.query(`CREATE ROLE ${nestedRole} NOLOGIN`);
    try {
      await admin.query(`GRANT ${nestedRole} TO ${role}`);
      await begin();
      expect((await stale.query('SELECT id FROM source_items WHERE id=$1', [source])).rowCount).toBe(0);
      await stale.query('ROLLBACK');
      await admin.query(`REVOKE ${nestedRole} FROM ${role}`);
    } finally { await admin.query(`DROP ROLE ${nestedRole}`); }
    await begin();
    expect((await stale.query("UPDATE source_items SET title='During admitted scan' WHERE id=$1", [source])).rowCount).toBe(1);
    await closer.query('BEGIN');
    await closer.query("SET LOCAL lock_timeout='200ms'");
    await expect(closer.query('DELETE FROM source_scan_admissions WHERE id=$1', [admission])).rejects.toMatchObject({ code: '55P03' });
    await closer.query('ROLLBACK');
    await stale.query('COMMIT');
    await closer.query('DELETE FROM source_scan_admissions WHERE id=$1', [admission]);
    const retired = await admin.query('SELECT active,retired_at IS NOT NULL AS retired FROM source_scan_role_scopes WHERE role_name=$1', [role]);
    expect(retired.rows).toEqual([{ active: false, retired: true }]);
    await begin();
    expect((await stale.query('SELECT id FROM source_items WHERE id=$1', [source])).rowCount).toBe(0);
    expect((await stale.query("UPDATE source_items SET title='Late write' WHERE id=$1", [source])).rowCount).toBe(0);
    await stale.query('SAVEPOINT reuse_same');
    await expect(insert(randomUUID(), job)).rejects.toMatchObject({ code: '42501' });
    await stale.query('ROLLBACK TO SAVEPOINT reuse_same');
    await stale.query('SAVEPOINT reuse_new');
    await expect(insert(randomUUID(), secondJob)).rejects.toMatchObject({ code: '42501' });
    await stale.query('ROLLBACK TO SAVEPOINT reuse_new');
    await stale.query('ROLLBACK');
    expect((await admin.query('SELECT title FROM source_items WHERE id=$1', [source])).rows).toEqual([{ title: 'During admitted scan' }]);
    await expect(admin.query('UPDATE source_scan_role_scopes SET active=true WHERE role_name=$1', [role]))
      .rejects.toMatchObject({ code: '23514' });
    const oldOid = (await admin.query<{ oid: string }>('SELECT oid::text FROM pg_roles WHERE rolname=$1', [role])).rows[0]!.oid;
    await stale.end(); staleClosed = true;
    const renamed = 'source_worker_job_bound_renamed';
    await admin.query(`ALTER ROLE ${role} RENAME TO ${renamed}`);
    const renamedUrl = new URL(databaseUrl); renamedUrl.username = renamed;
    const renamedPeer = new Client({ connectionString: renamedUrl.toString() });
    await renamedPeer.connect();
    try {
      await renamedPeer.query('BEGIN');
      await renamedPeer.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true)", [scope.tenant, scope.workspace]);
      expect((await renamedPeer.query('SELECT id FROM source_items WHERE id=$1', [source])).rowCount).toBe(0);
      await renamedPeer.query('ROLLBACK');
    } finally { await renamedPeer.end(); await admin.query(`ALTER ROLE ${renamed} RENAME TO ${role}`); }
    await admin.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
    await admin.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOBYPASSRLS`);
    await admin.query(`GRANT USAGE ON SCHEMA public TO ${role}; GRANT SELECT ON source_items TO ${role}`);
    const newOid = (await admin.query<{ oid: string }>('SELECT oid::text FROM pg_roles WHERE rolname=$1', [role])).rows[0]!.oid;
    expect(newOid).not.toBe(oldOid);
    const replacementRole = new Client({ connectionString: url.toString() });
    await replacementRole.connect();
    try {
      await replacementRole.query('BEGIN');
      await replacementRole.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true)", [scope.tenant, scope.workspace]);
      expect((await replacementRole.query('SELECT id FROM source_items WHERE id=$1', [source])).rowCount).toBe(0);
      await replacementRole.query('ROLLBACK');
    } finally { await replacementRole.end(); }
    await admin.query(`CREATE ROLE ${member} LOGIN INHERIT NOBYPASSRLS`); memberCreated = true;
    await admin.query(`GRANT USAGE ON SCHEMA public TO ${member}; GRANT SELECT ON source_items TO ${member}; GRANT ${role} TO ${member}`);
    const memberUrl = new URL(databaseUrl); memberUrl.username = member;
    const memberPeer = new Client({ connectionString: memberUrl.toString() });
    await memberPeer.connect();
    try {
      await memberPeer.query('BEGIN');
      await memberPeer.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true)", [scope.tenant, scope.workspace]);
      expect((await memberPeer.query('SELECT id FROM source_items WHERE id=$1', [source])).rowCount).toBe(0);
      await memberPeer.query('ROLLBACK');
    } finally { await memberPeer.end(); }
  } finally {
    if (memberCreated) await admin.query(`DROP OWNED BY ${member}; DROP ROLE ${member}`);
    if (!staleClosed) await stale.end();
    await closer.end();
    await admin.query('DELETE FROM source_items WHERE id=$1', [source]);
    await admin.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
  }
}
