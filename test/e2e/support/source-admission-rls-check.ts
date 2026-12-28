import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Client } from 'pg';

/** Called only after the enclosing test verifies the private cluster identity. */
export const checkSourceAdmissionTenantRls = async (admin: Client, databaseUrl: string, scope: { tenant: string; workspace: string; binding: string; catalog: string }): Promise<void> => {
  const migration = readFileSync('prisma/migrations/20260723153000_tenant_row_level_security/migration.sql', 'utf8');
  const start = migration.indexOf('CREATE OR REPLACE FUNCTION public.social_monitor_rls_system_access()');
  const end = migration.indexOf('DO $tenant_root_rls$');
  if (start < 0 || end <= start) throw new Error('Tenant RLS fixture migration not found');
  await admin.query("DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='social_monitor_tenant_system_runtime') THEN CREATE ROLE social_monitor_tenant_system_runtime NOLOGIN; END IF; END $$");
  await admin.query('CREATE ROLE source_admission_fixture LOGIN NOINHERIT NOBYPASSRLS');
  await admin.query(migration.slice(start, end));
  for (const table of ['source_scan_admissions', 'scan_leases']) {
    await admin.query(`ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY`);
    await admin.query(`ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY`);
    await admin.query(`DROP POLICY IF EXISTS tenant_isolation ON "${table}"`);
    await admin.query(`CREATE POLICY tenant_isolation ON "${table}" `
      + 'USING (public.social_monitor_rls_workspace_match(tenant_id, workspace_id)) '
      + 'WITH CHECK (public.social_monitor_rls_workspace_match(tenant_id, workspace_id))');
  }
  await admin.query('GRANT USAGE ON SCHEMA public TO source_admission_fixture');
  await admin.query('GRANT SELECT, INSERT, DELETE ON source_scan_admissions, scan_leases TO source_admission_fixture');
  await admin.query('GRANT UPDATE(id) ON source_scan_admissions TO source_admission_fixture');
  await admin.query('GRANT EXECUTE ON FUNCTION public.source_scan_scope_matches(uuid,uuid,uuid,text) TO source_admission_fixture');
  await admin.query('GRANT EXECUTE ON FUNCTION public.source_active_job_admission_matches(uuid,uuid,uuid) TO source_admission_fixture');
  const fixture = { tenant: scope.tenant, workspace: scope.workspace, binding: scope.binding, catalog: scope.catalog,
    otherBinding: randomUUID(), otherAdmission: randomUUID(), otherJob: randomUUID(),
    crossTenant: randomUUID(), crossWorkspace: randomUUID(), crossBinding: randomUUID(),
    crossAdmission: randomUUID(), crossJob: randomUUID() };
  await admin.query('INSERT INTO source_scan_role_scopes(role_oid,role_name,tenant_id,workspace_id,source_binding_id,provider_key) '
    + "SELECT oid::bigint,rolname,$1,$2,$3,'fake-source' FROM pg_roles WHERE rolname='source_admission_fixture'",
  [fixture.tenant, fixture.workspace, fixture.binding]);
  await admin.query("UPDATE source_scan_role_scopes SET active=true WHERE role_name='source_admission_fixture'");
  await admin.query('INSERT INTO source_scan_admissions(id,tenant_id,workspace_id,source_binding_id,scan_job_id,provider_key,acquired_at) '
    + "VALUES ($1,$2,$3,$4,$5,'fake-source',now()),($6,$7,$8,$9,$10,'fake-source',now())",
  [fixture.otherAdmission, fixture.tenant, fixture.workspace, fixture.otherBinding, fixture.otherJob,
    fixture.crossAdmission, fixture.crossTenant, fixture.crossWorkspace, fixture.crossBinding, fixture.crossJob]);
  await admin.query('INSERT INTO scan_leases(id,tenant_id,workspace_id,scan_job_id,worker_id,fencing_token,leased_at,expires_at) '
    + "VALUES ($1,$2,$3,$4,'synthetic','synthetic',now(),now()+interval '1 hour')",
  [randomUUID(), fixture.tenant, fixture.workspace, fixture.otherJob]);
  const run = promisify(execFile);
  await run(process.execPath, ['-r', 'ts-node/register', '-r', 'tsconfig-paths/register',
    'test/e2e/support/source-admission-rls-child.ts'], {
    timeout: 25_000, maxBuffer: 64_000,
    env: { PATH: process.env.PATH, SOURCE_ISOLATION_TEST_DATABASE_URL: databaseUrl,
      SOURCE_ISOLATION_TEST_PG_ROOT: process.env.SOURCE_ISOLATION_TEST_PG_ROOT,
      SOURCE_ADMISSION_TEST_FIXTURE: JSON.stringify(fixture), TS_NODE_TRANSPILE_ONLY: 'true',
      TS_NODE_COMPILER_OPTIONS: '{"rootDir":"."}', NODE_ENV: 'test' },
  });
  const preserved = await admin.query('SELECT '
    + '(SELECT count(*)::int FROM source_scan_admissions WHERE id=$1) AS admission, '
    + '(SELECT count(*)::int FROM scan_leases WHERE scan_job_id=$2) AS lease',
  [fixture.otherAdmission, fixture.otherJob]);
  expect(preserved.rows).toEqual([{ admission: 1, lease: 1 }]);
};
