// Contained synthetic test only. It verifies the database before opening a
// restricted login and never accepts a configured application database URL.
import assert from 'node:assert/strict';
import { lstatSync, realpathSync } from 'node:fs';
import { Client } from 'pg';
import { CryptoIdGenerator, tenantId, workspaceId } from '@social-monitor/shared-kernel';
import { PostgresRuntimePoolRegistry, resolvePostgresRuntimePoolConfig, runWithTenantDatabaseAccess,
  type PrismaPgRuntimeClientConstructor } from '@social-monitor/platform-persistence';
import { loadPrismaRuntimeClient } from '@social-monitor/platform-persistence/prisma-runtime-client';
import { PrismaScanLeaseAdapter } from '../../../libs/ingestion/adapters/persistence/prisma/prisma-scan-lease.adapter';
import { resolveAttemptAdmissionId } from '../../../libs/ingestion/adapters/persistence/prisma/prisma-attempt-admission-id';
import type { PrismaIngestionClient } from '../../../libs/ingestion/adapters/persistence/prisma/prisma-ingestion-client';

type RuntimeClient = PrismaIngestionClient & { $disconnect(): Promise<void> };
const tenant = '70000000-0000-4000-8000-000000000001';
const workspace = '70000000-0000-4000-8000-000000000002';
const binding = '70000000-0000-4000-8000-000000000013';
const expectedAdmission = '70000000-0000-4000-8000-000000000014';
const job = '70000000-0000-4000-8000-000000000015';

async function main(): Promise<void> {
  const root = process.env.SOURCE_ATTEMPT_FIXTURE_ROOT;
  const port = process.env.SOURCE_ATTEMPT_FIXTURE_PORT;
  const adminName = process.env.SOURCE_ATTEMPT_FIXTURE_ADMIN;
  if (!root || !/^\/tmp\/TEST-source-fence-pg-[A-Za-z0-9_]+$/.test(root) ||
      !port || !/^[0-9]{1,5}$/.test(port) || Number(port) < 1024 || Number(port) > 65535 ||
      ['5432', '5433'].includes(port) || !adminName || !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(adminName)) {
    throw new Error('Invalid private attempt fixture');
  }
  const info = lstatSync(root), data = lstatSync(`${root}/data`);
  if (!info.isDirectory() || !data.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    throw new Error('Invalid private attempt directory');
  }
  const url = new URL(`postgresql://127.0.0.1:${port}/test_source_attempt_bound`);
  url.username = adminName;
  const admin = new Client({ connectionString: url.toString() });
  await admin.connect();
  let runtime: Awaited<ReturnType<PostgresRuntimePoolRegistry['acquire']>> | undefined;
  const registry = new PostgresRuntimePoolRegistry();
  try {
    const check = await admin.query<{ data: string; db: string; port: number; superuser: boolean }>(
      "SELECT current_setting('data_directory') AS data,current_database() AS db,inet_server_port() AS port, " +
      '(SELECT rolsuper FROM pg_roles WHERE rolname=session_user) AS superuser');
    const identity = check.rows[0];
    if (!identity || realpathSync(identity.data) !== realpathSync(`${root}/data`) ||
        identity.db !== 'test_source_attempt_bound' || identity.port !== Number(port) || !identity.superuser) {
      throw new Error('Private attempt database identity mismatch');
    }
    url.username = 'attempt_bound_prisma';
    const ctor = loadPrismaRuntimeClient<PrismaPgRuntimeClientConstructor<RuntimeClient>>();
    runtime = await registry.acquire(resolvePostgresRuntimePoolConfig({ DATABASE_URL: url.toString(),
      POSTGRES_RUNTIME_PROCESS: 'ingestion-worker', POSTGRES_RUNTIME_POOL_MIN: '0', POSTGRES_RUNTIME_POOL_MAX: '2' }), ctor);
    const client = runtime.client as RuntimeClient;
    const adapter = new PrismaScanLeaseAdapter(client, new CryptoIdGenerator(), resolveAttemptAdmissionId);
    const scope = { tenantId: tenantId(tenant), workspaceId: workspaceId(workspace) };
    const command = { ...scope, sourceBindingId: binding, providerKey: 'fake-source', scanJobId: job,
      workerId: 'synthetic-worker', leasedAt: new Date('2026-12-01T00:00:00Z'), ttlSeconds: 60 };
    const lease = await runWithTenantDatabaseAccess(scope, () => adapter.acquire(command));
    assert.ok(lease);
    assert.equal(lease.sourceAdmissionId, expectedAdmission);
    await runWithTenantDatabaseAccess(scope, () => adapter.release(lease));
    assert.equal(await runWithTenantDatabaseAccess(scope, () => adapter.acquire(command)), null);
    const state = await admin.query<{ admissions: string; leases: string; claims: string }>(
      'SELECT (SELECT count(*) FROM source_scan_admissions WHERE id=$1)::text AS admissions, ' +
      '(SELECT count(*) FROM scan_leases WHERE scan_job_id=$2)::text AS leases, ' +
      '(SELECT count(*) FROM source_scan_attempt_claims WHERE admission_id=$1)::text AS claims', [expectedAdmission, job]);
    assert.deepEqual(state.rows, [{ admissions: '0', leases: '0', claims: '1' }]);
    process.stdout.write('SYNTHETIC_ATTEMPT_PRISMA_LEASE_PASSED\n');
  } finally {
    try { await runtime?.close(); } finally { await admin.end(); }
  }
}

main().catch((error: unknown) => {
  const name = error instanceof Error && /^[A-Za-z][A-Za-z0-9]{0,50}$/.test(error.name) ? error.name : 'Error';
  const code = typeof error === 'object' && error !== null && 'code' in error &&
    typeof error.code === 'string' && /^[A-Za-z0-9]{1,12}$/.test(error.code) ? error.code : 'unknown';
  process.stderr.write(`Synthetic attempt Prisma test failed: ${name} ${code}\n`);
  process.exitCode = 1;
});
