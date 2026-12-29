import { randomUUID } from 'node:crypto';
import { Client } from 'pg';

type Scope = { tenant: string; workspace: string; interest: string; templateBinding: string };

/** The caller has already checked the private synthetic database identity. */
export async function checkJobBoundSourceRole(admin: Client, databaseUrl: string, scope: Scope): Promise<void> {
  const role = 'source_worker_job_bound_fixture', binding = randomUUID(), job = randomUUID(), source = randomUUID();
  const secondJob = randomUUID(), admission = randomUUID();
  await admin.query('INSERT INTO source_bindings(id,tenant_id,workspace_id,interest_id,source_catalog_entry_id,capability_profile_version,status,config,updated_at) '
    + "SELECT $1,tenant_id,workspace_id,interest_id,source_catalog_entry_id,capability_profile_version,'ENABLED','{}',now() FROM source_bindings WHERE id=$2",
  [binding, scope.templateBinding]);
  await admin.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOBYPASSRLS`);
  await admin.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
  await admin.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON source_scan_admissions,source_items,feed_items TO ${role}`);
  await admin.query(`GRANT EXECUTE ON FUNCTION public.source_scan_scope_matches(uuid,uuid,uuid,text) TO ${role}`);
  await admin.query('INSERT INTO source_scan_role_scopes(role_oid,role_name,tenant_id,workspace_id,source_binding_id,provider_key,bound_scan_job_id) '
    + "SELECT oid::bigint,rolname,$1,$2,$3,'fake-source',$4 FROM pg_roles WHERE rolname=$5",
  [scope.tenant, scope.workspace, binding, job, role]);
  await admin.query('UPDATE source_scan_role_scopes SET active=true WHERE role_name=$1', [role]);
  await admin.query('INSERT INTO source_items(id,tenant_id,workspace_id,source_binding_id,provider_key,provider_item_id,canonical_url,title,body,published_at,content_hash,observed_at,metadata) '
    + "VALUES($1,$2,$3,$4,'fake-source','job-bound-fixture','https://example.test/job-bound','Original','Fixture',now(),'fixture',now(),'{}')",
  [source, scope.tenant, scope.workspace, binding]);
  const url = new URL(databaseUrl); url.username = role;
  const stale = new Client({ connectionString: url.toString() });
  const closer = new Client({ connectionString: databaseUrl });
  await stale.connect(); await closer.connect();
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
    await stale.query('SAVEPOINT wrong_job');
    await expect(insert(randomUUID(), secondJob)).rejects.toMatchObject({ code: '42501' });
    await stale.query('ROLLBACK TO SAVEPOINT wrong_job');
    await insert(admission, job);
    await stale.query('COMMIT');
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
  } finally {
    await stale.end(); await closer.end();
    await admin.query('DELETE FROM source_items WHERE id=$1', [source]);
    await admin.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
  }
}
