import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import type { Client } from 'pg';
import {
  PostgresRuntimePoolRegistry, resolvePostgresRuntimePoolConfig, runWithTenantDatabaseAccess,
  type PrismaPgRuntimeClientConstructor, type PrismaPgRuntimeConnectionLease,
} from '@social-monitor/platform-persistence';
import { loadPrismaRuntimeClient } from '@social-monitor/platform-persistence/prisma-runtime-client';
import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import type { PrismaIngestionClient } from '../../../libs/ingestion/adapters/persistence/prisma/prisma-ingestion-client';
import { PrismaScanCursorRepository } from '../../../libs/ingestion/adapters/persistence/prisma/prisma-scan-cursor.repository';

type Fixture = Readonly<{
  tenant: string; workspace: string;
  a: Readonly<{ binding: string; policy: string }>;
  b: Readonly<{ binding: string; policy: string }>;
}>;
type RuntimeClient = PrismaIngestionClient & { $disconnect(): Promise<void> };
type RuntimeLease = PrismaPgRuntimeConnectionLease<RuntimeClient>;
type Source = { binding: string; policy: string; role: string; job: string; admission: string };

/** Only for the runner's verified private cluster, with two unused synthetic bindings. */
export async function checkSourceCursorGenerationAdapter(admin: Client, databaseUrl: string, fixture: Fixture): Promise<void> {
  const url = new URL(databaseUrl);
  const root = process.env.SOURCE_ISOLATION_TEST_PG_ROOT;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' || !url.port ||
      ['5432', '5433'].includes(url.port) || url.password || url.search || url.hash ||
      !/^test_source_isolation_[a-z0-9_]+$/.test(url.pathname.slice(1)) ||
      !root || !/^\/tmp\/TEST-source-isolation-pg\.[A-Za-z0-9]+$/.test(root) ||
      ![fixture.tenant, fixture.workspace, fixture.a.binding, fixture.a.policy, fixture.b.binding, fixture.b.policy].every((id) => uuid.test(id)) ||
      fixture.a.binding === fixture.b.binding) throw new Error('Invalid synthetic cursor test scope');
  const rootStat = lstatSync(root), dataStat = lstatSync(`${root}/data`);
  if (!rootStat.isDirectory() || !dataStat.isDirectory() || rootStat.uid !== process.getuid?.() || (rootStat.mode & 0o077) !== 0) {
    throw new Error('Private synthetic cursor cluster custody mismatch');
  }
  const identity = await admin.query<{ data: string; db: string; host: string; port: number; superuser: boolean }>(
    "SELECT current_setting('data_directory') AS data,current_database() AS db,inet_server_addr()::text AS host,inet_server_port() AS port, " +
    "(SELECT rolsuper FROM pg_roles WHERE rolname=session_user) AS superuser");
  const info = identity.rows[0];
  if (!info || realpathSync(info.data) !== realpathSync(`${root}/data`) || info.db !== url.pathname.slice(1) ||
      !['127.0.0.1', '127.0.0.1/32'].includes(info.host) || info.port !== Number(url.port) || !info.superuser) {
    throw new Error('Synthetic cursor admin identity mismatch');
  }
  const scope = { tenantId: tenantId(fixture.tenant), workspaceId: workspaceId(fixture.workspace) };
  const makeSource = (input: Fixture['a']): Source => ({ ...input,
    role: `source_cursor_adapter_${randomUUID().replaceAll('-', '')}`, job: randomUUID(), admission: randomUUID() });
  const a = makeSource(fixture.a), b = makeSource(fixture.b), sources = [a, b];
  const roles: string[] = [], admissions: string[] = [];
  const cursorIds: string[] = [];
  const registryA = new PostgresRuntimePoolRegistry(), registryB = new PostgresRuntimePoolRegistry();
  let runtimeA: RuntimeLease | undefined, runtimeB: RuntimeLease | undefined;
  let failure: unknown;
  try {
    const existing = await admin.query('SELECT source_binding_id FROM cursor_checkpoints WHERE tenant_id=$1 AND workspace_id=$2 AND source_binding_id=ANY($3::uuid[]) '
      + 'UNION ALL SELECT source_binding_id FROM source_scan_admissions WHERE tenant_id=$1 AND workspace_id=$2 AND source_binding_id=ANY($3::uuid[]) '
      + 'UNION ALL SELECT source_binding_id FROM source_scan_role_scopes WHERE tenant_id=$1 AND workspace_id=$2 AND source_binding_id=ANY($3::uuid[]) AND active',
    [fixture.tenant, fixture.workspace, [a.binding, b.binding]]);
    if (existing.rows.length !== 0) throw new Error('Synthetic cursor bindings must be unused');
    for (const source of sources) {
      const valid = await admin.query('SELECT 1 FROM source_bindings s JOIN source_catalog_entries c ON c.id=s.source_catalog_entry_id '
        + 'JOIN scan_policies p ON p.source_binding_id=s.id AND p.tenant_id=s.tenant_id AND p.workspace_id=s.workspace_id '
        + "WHERE s.id=$1 AND s.tenant_id=$2 AND s.workspace_id=$3 AND p.id=$4 AND c.provider_key='fake-source' AND s.status='ENABLED' AND s.deleted_at IS NULL",
      [source.binding, fixture.tenant, fixture.workspace, source.policy]);
      if (valid.rowCount !== 1) throw new Error('Synthetic cursor binding does not match its fixture');
      await admin.query(`CREATE ROLE ${source.role} LOGIN NOINHERIT NOBYPASSRLS`);
      roles.push(source.role);
      await admin.query(`GRANT USAGE ON SCHEMA public TO ${source.role}`);
      await admin.query(`GRANT SELECT,INSERT,UPDATE ON cursor_checkpoints TO ${source.role}`);
      await admin.query(`GRANT SELECT ON source_scan_admissions TO ${source.role}`);
      await admin.query(`GRANT EXECUTE ON FUNCTION public.source_scan_scope_matches(uuid,uuid,uuid,text),`
        + `public.source_scan_cursor_generation(uuid,uuid,uuid,text,uuid,uuid),`
        + `public.source_scan_cursor_generation_matches(uuid,uuid,uuid,text,uuid,uuid,uuid),`
        + `public.source_scan_cursor_admission_matches(uuid,uuid,uuid,text) TO ${source.role}`);
      await admin.query('INSERT INTO source_scan_role_scopes(role_oid,role_name,tenant_id,workspace_id,source_binding_id,provider_key) '
        + "SELECT oid::bigint,rolname,$1,$2,$3,'fake-source' FROM pg_roles WHERE rolname=$4",
      [fixture.tenant, fixture.workspace, source.binding, source.role]);
      await admin.query('UPDATE source_scan_role_scopes SET active=true WHERE role_name=$1', [source.role]);
      await admin.query("INSERT INTO source_scan_admissions(id,tenant_id,workspace_id,source_binding_id,provider_key,scan_job_id,acquired_at) VALUES ($1,$2,$3,$4,'fake-source',$5,now())",
        [source.admission, fixture.tenant, fixture.workspace, source.binding, source.job]);
      admissions.push(source.admission);
    }
    // A registry owns one URL per process in production. Isolated test registries
    // allow two real source logins here without mutating the caller's registry.
    const ctor = loadPrismaRuntimeClient<PrismaPgRuntimeClientConstructor<RuntimeClient>>();
    const connect = (source: Source, registry: PostgresRuntimePoolRegistry) => {
      const scoped = new URL(url); scoped.username = source.role;
      return registry.acquire(resolvePostgresRuntimePoolConfig({
        DATABASE_URL: scoped.toString(), POSTGRES_RUNTIME_PROCESS: 'ingestion-worker',
        POSTGRES_RUNTIME_POOL_MIN: '0', POSTGRES_RUNTIME_POOL_MAX: '2',
      }), ctor);
    };
    runtimeA = await connect(a, registryA);
    runtimeB = await connect(b, registryB);
    for (const [runtime, source] of [[runtimeA, a], [runtimeB, b]] as const) {
      const rows = await runWithTenantDatabaseAccess(scope, () => runtime.client.$queryRaw<readonly {
        login: string; role: string; database: string; host: string; port: number;
      }[]>`SELECT session_user::text AS login,current_user::text AS role,current_database() AS database,
          inet_server_addr()::text AS host,inet_server_port() AS port`);
      if (rows.length !== 1 || rows[0]?.login !== source.role || rows[0]?.role !== source.role ||
          rows[0]?.database !== info.db || rows[0]?.host !== info.host || rows[0]?.port !== info.port) {
        throw new Error('Synthetic cursor Prisma identity mismatch');
      }
    }
    const ids = { generate: () => { const id = randomUUID(); cursorIds.push(id); return id; } };
    const repoA = new PrismaScanCursorRepository(runtimeA.client, ids);
    const repoB = new PrismaScanCursorRepository(runtimeB.client, ids);
    const query = (source: Source) => ({ ...scope, sourceBindingId: source.binding, providerKey: 'fake-source',
      scan: { admissionId: source.admission, scanJobId: source.job } });
    const read = (repo: PrismaScanCursorRepository, source: Source) => runWithTenantDatabaseAccess(scope, () => repo.findBySourceBinding(query(source)));
    const save = (repo: PrismaScanCursorRepository, source: Source, cursor: string) =>
      runWithTenantDatabaseAccess(scope, () => repo.save({ ...query(source), cursor, committedAt: new Date() }));
    expect(await read(repoA, a)).toBeNull();
    expect(await read(repoB, b)).toBeNull();
    await save(repoA, a, 'synthetic-a-first');
    await save(repoA, a, 'synthetic-a-updated');
    expect(await read(repoA, a)).toMatchObject({ cursor: 'synthetic-a-updated' });
    await expect(runWithTenantDatabaseAccess(scope, () => repoA.findBySourceBinding({ ...query(a),
      scan: { admissionId: b.admission, scanJobId: a.job } }))).rejects.toThrow(/source cursor admission unavailable/i);
    await expect(runWithTenantDatabaseAccess(scope, () => repoA.save({ ...query(b),
      cursor: 'synthetic-forbidden', committedAt: new Date() }))).rejects.toThrow(/source cursor authority unavailable/i);
    await save(repoB, b, 'synthetic-b');
    expect(await read(repoB, b)).toMatchObject({ cursor: 'synthetic-b' });
    expect(await read(repoA, a)).toMatchObject({ cursor: 'synthetic-a-updated' });
    const rows = await admin.query('SELECT source_binding_id,cursor_payload FROM cursor_checkpoints '
      + 'WHERE tenant_id=$1 AND workspace_id=$2 AND source_binding_id=ANY($3::uuid[]) AND provider_key=$4',
    [fixture.tenant, fixture.workspace, [a.binding, b.binding], 'fake-source']);
    expect(rows.rows).toEqual(expect.arrayContaining([
      { source_binding_id: a.binding, cursor_payload: { cursor: 'synthetic-a-updated' } },
      { source_binding_id: b.binding, cursor_payload: { cursor: 'synthetic-b' } },
    ]));
    expect(rows.rows).toHaveLength(2);
  } catch (error) { failure = error; }
  const cleanupErrors: unknown[] = [];
  for (const runtime of [runtimeA, runtimeB]) {
    if (runtime) try { await runtime.close(); } catch (error) { cleanupErrors.push(error); }
  }
  for (const [registry, runtime] of [[registryA, runtimeA], [registryB, runtimeB]] as const) {
    if (!runtime) try { await registry.teardownForTests(); } catch (error) { cleanupErrors.push(error); }
  }
  // Preserve the source admission if a client may still write.
  if (cleanupErrors.length === 0) {
    try {
      await admin.query('DELETE FROM cursor_checkpoints WHERE tenant_id=$1 AND workspace_id=$2 '
        + 'AND source_binding_id=ANY($3::uuid[]) AND id=ANY($4::uuid[])',
      [fixture.tenant, fixture.workspace, [a.binding, b.binding], cursorIds]);
      for (const admission of admissions) await admin.query('DELETE FROM source_scan_admissions WHERE id=$1', [admission]);
      for (const role of roles) {
        await admin.query('UPDATE source_scan_role_scopes SET active=false WHERE role_name=$1 AND active', [role]);
        await admin.query(`DROP OWNED BY ${role}`);
        await admin.query(`DROP ROLE ${role}`);
      }
    } catch (error) { cleanupErrors.push(error); }
  }
  if (cleanupErrors.length) throw new AggregateError([...(failure === undefined ? [] : [failure]), ...cleanupErrors], 'Synthetic cursor client cleanup unproven');
  if (failure !== undefined) throw failure;
}
