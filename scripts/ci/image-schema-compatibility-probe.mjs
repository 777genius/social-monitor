// Executed inside an immutable TEST image; every application import belongs to that image.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import process from 'node:process';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
const loadImageModule = createRequire('/app/package.json');
const action = process.argv[1];
assert(['retained', 'failed', 'succeeded', 'running', 'hold', 'scope'].includes(action));
const persistence = loadImageModule('/app/dist/libs/platform/persistence/src/index.js');
const { ScanAttempt } = loadImageModule('/app/dist/libs/ingestion/domain/index.js');
const { PrismaIngestionConnection } = loadImageModule('/app/dist/libs/ingestion/adapters/persistence/prisma/prisma-ingestion-connection.js');
const { PrismaScanAttemptRepository } = loadImageModule('/app/dist/libs/ingestion/adapters/persistence/prisma/prisma-scan-attempt.repository.js');
const scope = { tenantId: 'dededede-4444-4444-8444-444444444444',
  workspaceId: 'efefefef-4444-4444-8444-444444444444' };
const job = 'abababab-4444-4444-8444-444444444444';
const other = { ...scope, workspaceId: 'efefefef-5555-4555-8555-555555555555' };
const query = { ...scope, scanJobId: job };
const scoped = (fn) => persistence.runWithTenantDatabaseAccess(scope, fn);
const running = () => ScanAttempt.start({ ...scope, scanJobId: job,
  sourceBindingId: 'cdcdcdcd-4444-4444-8444-444444444444', attemptNumber: 2,
  startedAt: new Date('2026-12-04T10:00:00Z') });
const failed = () => running().fail({ finishedAt: new Date('2026-12-04T10:00:01Z'),
  failureReason: 'TEST failure', failureMetadata: { category: 'TEST' } });
const succeeded = () => running().succeed({ finishedAt: new Date('2026-12-04T10:00:02Z'),
  fetched: 1, inserted: 1, skippedDuplicates: 0, projected: 1 });
const ready = (pid) => fs.writeFileSync('/tmp/compat-ready', String(pid));
async function wait(keepAlive, timeout = 90_000) {
  const end = Date.now() + timeout;
  while (!fs.existsSync('/tmp/compat-go')) {
    assert(Date.now() < end, 'barrier-timeout');
    if (keepAlive) await keepAlive();
    await delay(200);
  }
}
async function main() {
  const database = new URL(process.env.DATABASE_URL ?? '');
  assert.deepEqual([database.protocol, database.username, database.hostname, database.port, database.pathname],
    ['postgresql:', 'e2e_api', 'postgres', '5432', '/e2e']);
  const connection = await PrismaIngestionConnection.create(persistence.defaultPostgresRuntimePoolConfig(
    database.href, 'daily-runner'));
  const repository = new PrismaScanAttemptRepository(connection);
  const pid = async () => Number((await scoped(() => connection.$queryRaw`SELECT pg_backend_pid() AS pid`))[0].pid);
  let retainedPid = null;
  try {
    const roles = await scoped(() => connection.$queryRaw`
      SELECT current_user::text AS name, rolsuper, rolbypassrls,
        pg_has_role(current_user,'social_monitor_tenant_system_runtime','MEMBER') AS system_access
      FROM pg_roles WHERE rolname=current_user`);
    assert.deepEqual(roles, [{ name: 'e2e_api', rolsuper: false, rolbypassrls: false, system_access: false }]);
    if (action === 'retained') {
      await scoped(() => repository.findByScanJob(query));
      retainedPid = await pid(); ready(retainedPid);
      // The migration command has a 300-second limit; retain the actual backend across it.
      await wait(async () => assert.equal(await pid(), retainedPid), 360_000);
      await scoped(() => repository.save(running()));
      assert.equal(await pid(), retainedPid, 'retained-backend-reconnected');
    } else if (action === 'hold') {
      await scoped(() => connection.$transaction(async (tx) => {
        await new PrismaScanAttemptRepository(tx).save(failed());
        const rows = await tx.$queryRaw`SELECT pg_backend_pid() AS pid`;
        ready(Number(rows[0].pid)); await wait();
      }, { isolationLevel: 'Serializable', timeout: 90_000 }));
    } else if (action === 'scope') {
      assert(await scoped(() => repository.findByScanJob(query)));
      assert.equal(await persistence.runWithTenantDatabaseAccess(other,
        () => repository.findByScanJob({ ...query, ...other })), null);
      assert.deepEqual(await persistence.runWithTenantDatabaseAccess(other,
        () => connection.$queryRaw`SELECT scan_job_id FROM scan_attempts WHERE scan_job_id=${job}::uuid`), []);
      assert.deepEqual(await persistence.runWithTenantDatabaseAccess(other, () => connection.$queryRaw`
        UPDATE scan_attempts SET status='RUNNING' WHERE scan_job_id=${job}::uuid RETURNING scan_job_id`), []);
      await assert.rejects(persistence.runWithTenantDatabaseAccess(other,
        () => repository.save(running())));
    } else {
      await scoped(() => repository.save(action === 'failed' ? failed()
        : action === 'succeeded' ? succeeded() : running()));
    }
  } finally { await connection.close(); }
  process.stdout.write(JSON.stringify({ action, passed: true, retained_pid: retainedPid }) + '\n');
}
main().catch(() => { process.stderr.write('image-schema-probe-failed\n'); process.exitCode = 1; });
