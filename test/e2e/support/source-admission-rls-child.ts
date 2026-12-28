import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { Client } from 'pg';
import { CryptoIdGenerator, tenantId, workspaceId } from '@social-monitor/shared-kernel';
import { runWithTenantDatabaseAccess } from '@social-monitor/platform-persistence';

import { PrismaIngestionWorkerConnection } from '../../../apps/ingestion-worker/src/adapters/persistence/prisma-ingestion-worker-connection';
import { PrismaScanLeaseAdapter } from '../../../libs/ingestion/adapters/persistence/prisma/prisma-scan-lease.adapter';

const run = async (): Promise<void> => {
  const input = process.env.SOURCE_ISOLATION_TEST_DATABASE_URL;
  const root = process.env.SOURCE_ISOLATION_TEST_PG_ROOT;
  const rawFixture = process.env.SOURCE_ADMISSION_TEST_FIXTURE;
  if (!input || !root || !rawFixture) throw new Error('A dedicated source-isolation test cluster is required');
  const fixture: Record<string, string> = JSON.parse(rawFixture);
  const expectedKeys = ['tenant', 'workspace', 'binding', 'otherBinding', 'otherAdmission', 'otherJob',
    'crossTenant', 'crossWorkspace', 'crossBinding', 'crossAdmission', 'crossJob', 'catalog'];
  if (Object.keys(fixture).sort().join(',') !== [...expectedKeys].sort().join(',') ||
      expectedKeys.some((key) => !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(fixture[key] ?? ''))) {
    throw new Error('Synthetic source fixture identity mismatch');
  }
  const url = new URL(input);
  if (url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' || !url.port ||
      ['5432', '5433'].includes(url.port) || url.password || url.search || url.hash ||
      !/^test_source_isolation_[a-z0-9_]+$/.test(url.pathname.slice(1)) ||
      !/^\/tmp\/TEST-source-isolation-pg\.[A-Za-z0-9]+$/.test(root)) {
    throw new Error('A dedicated source-isolation test cluster is required');
  }
  const rootInfo = lstatSync(root), dataInfo = lstatSync(`${root}/data`);
  if (!rootInfo.isDirectory() || !dataInfo.isDirectory() || rootInfo.uid !== process.getuid?.() ||
      (rootInfo.mode & 0o077) !== 0) throw new Error('Test cluster directory custody mismatch');
  const admin = new Client({ connectionString: input });
  await admin.connect();
  try {
    const identity = await admin.query<{ data: string; db: string; version: number }>(
      "SELECT current_setting('data_directory') AS data,current_database() AS db,current_setting('server_version_num')::int AS version",
    );
    if (realpathSync(identity.rows[0]!.data) !== realpathSync(`${root}/data`) ||
        identity.rows[0]!.db !== url.pathname.slice(1) || identity.rows[0]!.version < 170000) {
      throw new Error('Test cluster identity mismatch');
    }
  } finally {
    await admin.end();
  }

  url.username = 'source_admission_fixture';
  const raw = new Client({ connectionString: url.toString() });
  const connection = await PrismaIngestionWorkerConnection.createForProcess(url.toString(), 'ingestion-worker');
  await raw.connect();
  try {
    const adapter = new PrismaScanLeaseAdapter(connection, new CryptoIdGenerator());
    const first = { tenantId: tenantId(fixture.tenant!), workspaceId: workspaceId(fixture.workspace!) };
    await assert.rejects(runWithTenantDatabaseAccess(first, () => adapter.acquire({
      ...first, sourceBindingId: fixture.binding!, providerKey: 'wrong-provider', scanJobId: randomUUID(),
      workerId: 'synthetic-worker', leasedAt: new Date(), ttlSeconds: 60,
    })));
    const collision = await runWithTenantDatabaseAccess(first, () => adapter.acquire({
      ...first, sourceBindingId: fixture.binding!, providerKey: 'fake-source', scanJobId: fixture.otherJob!, workerId: 'synthetic-worker',
      leasedAt: new Date(), ttlSeconds: 60,
    }));
    assert.equal(collision, null, 'another source job identity must not be claimed');
    const a = await runWithTenantDatabaseAccess(first, () => adapter.acquire({
      ...first, sourceBindingId: fixture.binding!, providerKey: 'fake-source', scanJobId: randomUUID(), workerId: 'synthetic-worker',
      leasedAt: new Date(), ttlSeconds: 60,
    }));
    assert.ok(a?.sourceAdmissionId);
    await raw.query('BEGIN');
    try {
      await raw.query("SELECT set_config('social_monitor.tenant_id',$1,true), set_config('social_monitor.workspace_id',$2,true)",
        [first.tenantId, first.workspaceId]);
      const visible = await raw.query('SELECT id FROM source_scan_admissions WHERE id IN ($1,$2,$3)',
        [a.sourceAdmissionId, fixture.otherAdmission, fixture.crossAdmission]);
      assert.deepEqual(visible.rows, [{ id: a.sourceAdmissionId }]);
      const denied = await raw.query('DELETE FROM source_scan_admissions WHERE id=$1', [fixture.crossAdmission]);
      assert.equal(denied.rowCount, 0);
      // Tenant-only RLS is not a source fence. This must remain zero for a
      // fully isolated runtime, even within one tenant and workspace.
      await raw.query("SELECT set_config('social_monitor.source_binding_id',$1,true)", [fixture.otherBinding]);
      const otherSource = await raw.query('DELETE FROM source_scan_admissions WHERE id=$1',
        [fixture.otherAdmission]);
      assert.equal(otherSource.rowCount, 0, 'another source admission must be protected');
      const otherLease = await raw.query('DELETE FROM scan_leases WHERE scan_job_id=$1', [fixture.otherJob]);
      assert.equal(otherLease.rowCount, 0, 'another source job lease must be protected');
      await raw.query('SAVEPOINT unauthorized_scope');
      await assert.rejects(raw.query('SELECT role_oid FROM source_scan_role_scopes'),
        (error: { code?: string }) => error.code === '42501');
      await raw.query('ROLLBACK TO SAVEPOINT unauthorized_scope');
      await raw.query('SAVEPOINT unauthorized_job');
      await assert.rejects(raw.query('INSERT INTO scan_leases(id,tenant_id,workspace_id,scan_job_id,worker_id,fencing_token,leased_at,expires_at) '
        + "VALUES ($1,$2,$3,$4,'synthetic','synthetic',now(),now()+interval '1 hour')",
      [randomUUID(), first.tenantId, first.workspaceId, randomUUID()]),
      (error: { code?: string }) => error.code === '42501');
      await raw.query('ROLLBACK TO SAVEPOINT unauthorized_job');
    } finally {
      await raw.query('ROLLBACK');
    }
    const controller = new Client({ connectionString: input });
    const monitor = new Client({ connectionString: input });
    await controller.connect();
    await monitor.connect();
    try {
      const forbidden = (error: { code?: string }) => error.code === '23514';
      await assert.rejects(controller.query("DELETE FROM source_scan_role_scopes WHERE role_name='source_admission_fixture'"), forbidden);
      await assert.rejects(controller.query('TRUNCATE source_scan_role_scopes'), forbidden);
      await assert.rejects(controller.query("UPDATE source_scan_role_scopes SET source_binding_id=$1 WHERE role_name='source_admission_fixture'",
        [fixture.otherBinding]), forbidden);
      await assert.rejects(controller.query("UPDATE source_scan_role_scopes SET provider_key='wrong-provider' WHERE role_name='source_admission_fixture'"), forbidden);
      await assert.rejects(controller.query("UPDATE source_scan_role_scopes SET retired_at=now() WHERE role_name='source_admission_fixture'"), forbidden);
      await controller.query('CREATE ROLE source_admission_cancelled LOGIN NOINHERIT NOBYPASSRLS');
      await controller.query('INSERT INTO source_scan_role_scopes(role_oid,role_name,tenant_id,workspace_id,source_binding_id,provider_key) '
        + "SELECT oid::bigint,rolname,$1,$2,$3,'fake-source' FROM pg_roles WHERE rolname='source_admission_cancelled'",
      [first.tenantId, first.workspaceId, fixture.binding]);
      await controller.query("UPDATE source_scan_role_scopes SET retired_at=now() WHERE role_name='source_admission_cancelled'");
      await assert.rejects(controller.query("UPDATE source_scan_role_scopes SET active=true WHERE role_name='source_admission_cancelled'"), forbidden);
      await assert.rejects(controller.query("UPDATE source_scan_role_scopes SET retired_at=NULL WHERE role_name='source_admission_cancelled'"), forbidden);
      await controller.query('CREATE ROLE source_admission_next LOGIN NOINHERIT NOBYPASSRLS');
      await controller.query('GRANT USAGE ON SCHEMA public TO source_admission_next');
      await controller.query('GRANT SELECT,INSERT,DELETE ON source_scan_admissions,scan_leases TO source_admission_next');
      await controller.query('GRANT EXECUTE ON FUNCTION public.source_scan_scope_matches(uuid,uuid,uuid,text) TO source_admission_next');
      await assert.rejects(controller.query('INSERT INTO source_scan_role_scopes(role_oid,role_name,tenant_id,workspace_id,source_binding_id,provider_key,active) '
        + "SELECT oid::bigint,rolname,$1,$2,$3,'fake-source',true FROM pg_roles WHERE rolname='source_admission_next'",
      [first.tenantId, first.workspaceId, fixture.binding]), forbidden);
      await controller.query('INSERT INTO source_scan_role_scopes(role_oid,role_name,tenant_id,workspace_id,source_binding_id,provider_key) '
        + "SELECT oid::bigint,rolname,$1,$2,$3,'fake-source' FROM pg_roles WHERE rolname='source_admission_next'",
      [first.tenantId, first.workspaceId, fixture.binding]);
      await assert.rejects(controller.query("UPDATE source_scan_role_scopes SET active=true WHERE role_name='source_admission_next'"),
        (error: { code?: string }) => error.code === '23505', 'only one role can be active for a source');
      // Live catalog changes and disabled bindings must invalidate authority;
      // restoring the synthetic fixture permits the later lock test.
      const allowed = async () => {
        await raw.query('BEGIN');
        try {
          await raw.query("SELECT set_config('social_monitor.tenant_id',$1,true), set_config('social_monitor.workspace_id',$2,true)",
            [first.tenantId, first.workspaceId]);
          return (await raw.query<{ allowed: boolean }>('SELECT public.source_scan_scope_matches($1,$2,$3,$4) AS allowed',
            [first.tenantId, first.workspaceId, fixture.binding, 'fake-source'])).rows[0]!.allowed;
        } finally { await raw.query('ROLLBACK'); }
      };
      assert.equal(await allowed(), true);
      await controller.query("UPDATE source_catalog_entries SET provider_key='synthetic-other' WHERE id=$1", [fixture.catalog]);
      try { assert.equal(await allowed(), false); }
      finally { await controller.query("UPDATE source_catalog_entries SET provider_key='fake-source' WHERE id=$1", [fixture.catalog]); }
      await controller.query("UPDATE source_bindings SET status='PAUSED' WHERE id=$1", [fixture.binding]);
      try { assert.equal(await allowed(), false); }
      finally { await controller.query("UPDATE source_bindings SET status='ENABLED' WHERE id=$1", [fixture.binding]); }
      assert.equal(await allowed(), true);
      const pid = (await controller.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
      await raw.query('BEGIN');
      await raw.query("SELECT set_config('social_monitor.tenant_id',$1,true), set_config('social_monitor.workspace_id',$2,true)",
        [first.tenantId, first.workspaceId]);
      assert.equal((await raw.query<{ allowed: boolean }>('SELECT public.source_scan_scope_matches($1,$2,$3,$4) AS allowed',
        [first.tenantId, first.workspaceId, fixture.binding, 'fake-source'])).rows[0]!.allowed, true);
      const catalogChange = controller.query("UPDATE source_catalog_entries SET provider_key='synthetic-other' WHERE id=$1", [fixture.catalog])
        .then(() => null, (error: unknown) => error);
      let catalogWaiting = false;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const state = await monitor.query<{ wait: string | null }>('SELECT wait_event_type AS wait FROM pg_stat_activity WHERE pid=$1', [pid]);
        if (state.rows[0]?.wait === 'Lock') { catalogWaiting = true; break; }
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(catalogWaiting, true, 'catalog changes must wait for an authorized transaction');
      await raw.query('ROLLBACK');
      const catalogError = await catalogChange;
      if (catalogError !== null) throw catalogError;
      try { assert.equal(await allowed(), false); }
      finally { await controller.query("UPDATE source_catalog_entries SET provider_key='fake-source' WHERE id=$1", [fixture.catalog]); }
      await raw.query('BEGIN');
      await raw.query("SELECT set_config('social_monitor.tenant_id',$1,true), set_config('social_monitor.workspace_id',$2,true)",
        [first.tenantId, first.workspaceId]);
      const locked = await raw.query<{ allowed: boolean }>('SELECT public.source_scan_scope_matches($1,$2,$3,$4) AS allowed',
        [first.tenantId, first.workspaceId, fixture.binding, 'fake-source']);
      assert.equal(locked.rows[0]!.allowed, true);
      const revocation = controller.query("UPDATE source_scan_role_scopes SET active=false WHERE role_name='source_admission_fixture'")
        .then(() => null, (error: unknown) => error);
      let waiting = false;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const state = await monitor.query<{ wait: string | null }>('SELECT wait_event_type AS wait FROM pg_stat_activity WHERE pid=$1', [pid]);
        if (state.rows[0]?.wait === 'Lock') { waiting = true; break; }
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(waiting, true, 'revocation must wait for an active authority transaction');
      await raw.query('ROLLBACK');
      const revokeError = await revocation;
      if (revokeError !== null) throw revokeError;
      await assert.rejects(runWithTenantDatabaseAccess(first, () => adapter.release(a)));
      const retained = await controller.query('SELECT id FROM source_scan_admissions WHERE id=$1', [a.sourceAdmissionId]);
      assert.deepEqual(retained.rows, [{ id: a.sourceAdmissionId }]);
      await assert.rejects(
        controller.query("UPDATE source_scan_role_scopes SET active=true WHERE role_name='source_admission_fixture'"),
        (error: { code?: string }) => error.code === '23514',
        'a retired role must never be reactivated while old sessions may exist',
      );
      // Keep the original session connected while a fresh role is mapped to the
      // same binding. Activating a new role does not restore the old session.
      await controller.query("UPDATE source_scan_role_scopes SET active=true WHERE role_name='source_admission_next'");
      const nextUrl = new URL(input);
      nextUrl.username = 'source_admission_next';
      const next = new Client({ connectionString: nextUrl.toString() });
      await next.connect();
      try {
        await next.query('BEGIN');
        await next.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true)",
          [first.tenantId, first.workspaceId]);
        assert.deepEqual((await next.query('SELECT id FROM source_scan_admissions WHERE id=$1', [a.sourceAdmissionId])).rows,
          [{ id: a.sourceAdmissionId }]);
        await next.query('ROLLBACK');
        await assert.rejects(runWithTenantDatabaseAccess(first, () => adapter.release(a)));
      } finally {
        await next.end();
      }
    } finally {
      await raw.query('ROLLBACK');
      await monitor.end();
      await controller.end();
    }
  } finally {
    await raw.end();
    await connection.close();
  }
};

void run().catch((error: unknown) => {
  process.stderr.write(error instanceof assert.AssertionError &&
    error.message.startsWith('another source admission must be protected')
    ? 'Source admission isolation failed within the same workspace\n'
    : 'Source admission RLS fixture failed\n');
  process.exitCode = 1;
});
