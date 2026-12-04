import { Client } from 'pg';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { defaultPostgresRuntimePoolConfig, runWithTenantDatabaseAccess } from '@social-monitor/platform-persistence';
import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import { ScanAttempt } from '@social-monitor/ingestion/domain';
import { PrismaIngestionConnection } from '@social-monitor/ingestion/adapters/persistence/prisma/prisma-ingestion-connection';
import { PrismaScanAttemptRepository } from '@social-monitor/ingestion/adapters/persistence/prisma/prisma-scan-attempt.repository';
import { PrismaScanAttemptRepository as LegacyWriter } from '../fixtures/scan-attempt-legacy-writer.fixture';

const socket = process.env.TEST_READER_SUMMARY_PG_SOCKET;
const database = process.env.TEST_READER_SUMMARY_PG_DB;
if (!socket?.includes('TEST-reader-summary-') || !database ||
    !/^test_reader_summary_[a-z0-9_]+$/u.test(database)) throw Error('Synthetic PostgreSQL database required');
const scope = {
  tenantId: 'dededede-4444-4444-8444-444444444444',
  workspaceId: 'efefefef-4444-4444-8444-444444444444',
};
const originalMigration = 'prisma/migrations/20261130130000_scan_attempt_failure_metadata/migration.sql';
const compatibilityMigration = 'prisma/migrations/20261204110000_scan_attempt_legacy_metadata_compatibility/migration.sql';

test('forward migration repairs old writer transitions while preserving CHECK and tenant isolation', async () => {
  const admin = new Client({ host: socket, user: 'postgres', password: 'password', database });
  await admin.connect();
  let connection: PrismaIngestionConnection | undefined;
  try {
    // This suite owns a fresh disposable database. Reconstruct the pre-migration
    // column layout, then apply the exact committed migrations under their role.
    await admin.query('ALTER TABLE public.scan_attempts DROP COLUMN failure_metadata');
    await admin.query('ALTER TABLE public.scan_attempts OWNER TO social_monitor_public_schema_owner');
    await admin.query('GRANT USAGE, CREATE ON SCHEMA public TO social_monitor_public_schema_owner');
    await admin.query('GRANT USAGE ON SCHEMA public TO test_scan_runtime');
    await admin.query('GRANT SELECT, INSERT, UPDATE ON public.scan_attempts TO test_scan_runtime');
    await admin.query(readFileSync(originalMigration, 'utf8'));
    const url = 'postgresql://test_scan_runtime:password@localhost:5432/' + database + '?host=' + socket;
    connection = await PrismaIngestionConnection.create(defaultPostgresRuntimePoolConfig(url, 'daily-runner'));
    const current = new PrismaScanAttemptRepository(connection);
    const legacy = new LegacyWriter(connection);
    const id = randomUUID();
    const running = (attemptNumber: number) => ScanAttempt.start({
      scanJobId: id, tenantId: tenantId(scope.tenantId), workspaceId: workspaceId(scope.workspaceId),
      sourceBindingId: randomUUID(), attemptNumber, startedAt: new Date('2026-12-04T10:00:00Z'),
    });
    const first = running(1).fail({
      finishedAt: new Date('2026-12-04T10:00:01Z'), failureReason: 'TEST failure',
      failureMetadata: { category: 'TEST' },
    });
    const save = (writer: LegacyWriter | PrismaScanAttemptRepository, attempt: ScanAttempt) =>
      runWithTenantDatabaseAccess(scope, () => writer.save(attempt));
    await save(current, first);
    await expect(save(legacy, running(2))).rejects.toThrow();
    await admin.query(readFileSync(compatibilityMigration, 'utf8'));
    await expect(save(legacy, running(2))).resolves.toBeUndefined();
    let row = (await admin.query('SELECT status, failure_metadata FROM scan_attempts WHERE scan_job_id=$1::uuid', [id])).rows[0];
    expect(row).toEqual({ status: 'RUNNING', failure_metadata: null });

    await save(current, first);
    const succeeded = running(2).succeed({
      finishedAt: new Date('2026-12-04T10:00:02Z'), fetched: 1,
      inserted: 1, skippedDuplicates: 0, projected: 1,
    });
    await save(legacy, succeeded);
    row = (await admin.query('SELECT status, failure_metadata FROM scan_attempts WHERE scan_job_id=$1::uuid', [id])).rows[0];
    expect(row).toEqual({ status: 'SUCCEEDED', failure_metadata: null });
    await save(current, first);
    await expect(admin.query("UPDATE scan_attempts SET failure_metadata='[]'::jsonb WHERE scan_job_id=$1::uuid", [id])).rejects.toMatchObject({ code: '23514' });
    await expect(admin.query("UPDATE scan_attempts SET status='RUNNING',failure_metadata='{\"new\":true}'::jsonb WHERE scan_job_id=$1::uuid", [id])).rejects.toMatchObject({ code: '23514' });

    await Promise.all([save(legacy, running(3)), save(current, first)]);
    row = (await admin.query('SELECT status, failure_metadata FROM scan_attempts WHERE scan_job_id=$1::uuid', [id])).rows[0];
    expect(row.status === 'FAILED' ? row.failure_metadata : row.failure_metadata === null)
      .toEqual(row.status === 'FAILED' ? { category: 'TEST' } : true);
    await save(current, succeeded);
    expect((await admin.query('SELECT failure_metadata FROM scan_attempts WHERE scan_job_id=$1::uuid', [id])).rows[0].failure_metadata).toBeNull();

    const differentScope = { ...scope, workspaceId: 'efefefef-5555-4555-8555-555555555555' };
    await expect(runWithTenantDatabaseAccess(differentScope, () => legacy.findByScanJob({
      tenantId: tenantId(differentScope.tenantId), workspaceId: workspaceId(differentScope.workspaceId), scanJobId: id,
    }))).resolves.toBeNull();
    await expect(runWithTenantDatabaseAccess(differentScope, () => legacy.findByScanJob({
      tenantId: tenantId(scope.tenantId), workspaceId: workspaceId(scope.workspaceId), scanJobId: id,
    }))).rejects.toThrow('Prisma operation conflicts with database access scope');
    expect(await runWithTenantDatabaseAccess(differentScope, () => connection!.$queryRaw`
      SELECT scan_job_id FROM scan_attempts WHERE scan_job_id=${id}::uuid`)).toEqual([]);
    expect(await runWithTenantDatabaseAccess(differentScope, () => connection!.$queryRaw`
      UPDATE scan_attempts SET status='RUNNING' WHERE scan_job_id=${id}::uuid RETURNING scan_job_id`)).toEqual([]);
    await expect(runWithTenantDatabaseAccess(differentScope, () => legacy.save(running(4)))).rejects.toThrow();
    const policy = await admin.query("SELECT convalidated FROM pg_constraint WHERE conname='scan_attempt_failure_metadata_object'");
    expect(policy.rows).toEqual([{ convalidated: true }]);
    const roles = await admin.query("SELECT rolsuper,rolbypassrls,pg_has_role('test_scan_runtime','social_monitor_tenant_system_runtime','MEMBER') AS system_access FROM pg_roles WHERE rolname='test_scan_runtime'");
    expect(roles.rows).toEqual([{ rolsuper: false, rolbypassrls: false, system_access: false }]);
  } finally {
    await connection?.close();
    await admin.end();
  }
}, 30000);
