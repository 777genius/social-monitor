import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { checkScanJobAdmissionIsolation } from './scan-job-admission-isolation';
import { Client } from 'pg';
import { checkCandidateRetentionIsolation } from './source-candidate-retention-check';
import { prepareCaptureRole } from '../../../ops/deploy/provider-isolation/source-capture-role-provisioner';
import { checkBoundJobGeneration } from './source-job-generation-isolation';
import { checkJobBoundSourceRole } from './source-job-bound-role';
import { checkSharedRowIsolation } from './source-shared-row-isolation';
import { checkObservationSealRace } from './source-observation-seal-race';
import { checkProjectionReceiptScope, checkProjectorCannotAdmitScan } from './source-projection-receipt-scope';
import { seedAndCheckProjectionContext } from './source-projection-context-recovery';
import type { StagedProjectionProgress } from '../../../apps/ingestion-worker/src/adapters/feed/experimental-staged-projection-progress';

type Source = { binding: string; policy: string; role: string };
type Fixture = { tenant: string; workspace: string; interest: string; a: Source; b: Source };
type Message = { kind: 'held' | 'cursor-held' | 'projection-held' | 'projected-and-held' | 'rejected' | 'succeeded' | 'staged' | 'empty-staged' | 'read-staged' | 'worker-staged' | 'projected-stage' | 'project-stage-failed' | 'projected-batch' | 'project-batch-failed' | 'captured-only' | 'capture-released' | 'progress' | 'progress-failed'; leaseHeld?: boolean; fetched?: number; projected?: number; mismatchRejected?: boolean; subsetRejected?: boolean; supersetRejected?: boolean; contextRejected?: boolean; evidenceRejected?: boolean; changedRejected?: boolean; verifiedCount?: number; feedItemId?: string; lockTimeout?: boolean; before?: StagedProjectionProgress; after?: StagedProjectionProgress; progress?: StagedProjectionProgress; cursorRecovered?: boolean; attempted?: number; failed?: number; state?: string };

/** Caller has already established that admin is connected to its private synthetic cluster. */
export const checkScopedWorkerProcesses = async (admin: Client, databaseUrl: string, fixture: Fixture): Promise<void> => {
  for (const source of [fixture.a, fixture.b]) {
    await admin.query(`CREATE ROLE ${source.role} LOGIN NOINHERIT NOBYPASSRLS`);
    await admin.query(`GRANT USAGE ON SCHEMA public TO ${source.role}`);
    // Broad grants intentionally test the candidate restrictive policies; they
    // are not a production least-privilege grant set.
    await admin.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO ${source.role}`);
    await admin.query(`REVOKE ALL ON source_scan_role_scopes FROM ${source.role}`);
    await admin.query(`GRANT EXECUTE ON FUNCTION public.source_scan_scope_matches(uuid,uuid,uuid,text) TO ${source.role}`);
    await admin.query(`GRANT EXECUTE ON FUNCTION public.source_scan_cursor_generation(uuid,uuid,uuid,text,uuid,uuid),public.source_scan_cursor_generation_matches(uuid,uuid,uuid,text,uuid,uuid,uuid),public.source_scan_cursor_admission_matches(uuid,uuid,uuid,text) TO ${source.role}`);
    await admin.query(`GRANT EXECUTE ON FUNCTION public.source_active_admission_matches(uuid,uuid,uuid,uuid) TO ${source.role}`);
    await admin.query(`GRANT EXECUTE ON FUNCTION public.source_scan_job_policy_matches(uuid,uuid,uuid,uuid) TO ${source.role}`);
    await admin.query(`GRANT EXECUTE ON FUNCTION public.source_active_job_admission_matches(uuid,uuid,uuid) TO ${source.role}`);
    await admin.query(`GRANT EXECUTE ON FUNCTION public.source_projection_scope_matches(uuid,uuid,uuid,text) TO ${source.role}`);
    await admin.query(`GRANT EXECUTE ON FUNCTION public.source_observation_generation_matches(uuid,uuid,uuid,text,uuid,uuid,uuid) TO ${source.role}`);
    await admin.query('INSERT INTO source_scan_role_scopes(role_oid,role_name,tenant_id,workspace_id,source_binding_id,provider_key) '
      + "SELECT oid::bigint,rolname,$1,$2,$3,'fake-source' FROM pg_roles WHERE rolname=$4",
    [fixture.tenant, fixture.workspace, source.binding, source.role]);
    await admin.query('UPDATE source_scan_role_scopes SET active=true WHERE role_name=$1', [source.role]);
    const projector = source.role.replace('source_worker_', 'source_projector_');
    await admin.query(`CREATE ROLE ${projector} LOGIN NOINHERIT NOBYPASSRLS`);
    await admin.query(`GRANT USAGE ON SCHEMA public TO ${projector}`);
    await admin.query(`GRANT SELECT ON source_bindings,source_observation_batches,source_observation_inbox,source_item_engagement_snapshots TO ${projector}`);
    await admin.query(`GRANT SELECT,INSERT ON source_observation_projections TO ${projector}`);
    await admin.query(`GRANT SELECT,INSERT,UPDATE ON source_items,feed_items TO ${projector}`);
    await admin.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON feed_signal_baseline_samples TO ${projector}`);
    await admin.query(`GRANT EXECUTE ON FUNCTION public.source_observation_generation_matches(uuid,uuid,uuid,text,uuid,uuid,uuid) TO ${projector}`);
    await admin.query(`GRANT EXECUTE ON FUNCTION public.source_projection_scope_matches(uuid,uuid,uuid,text) TO ${projector}`);
    await admin.query(`GRANT EXECUTE ON FUNCTION public.source_projection_recover_context(uuid,uuid,uuid,uuid,text) TO ${projector}`);
    await admin.query('INSERT INTO source_scan_role_scopes(role_oid,role_name,tenant_id,workspace_id,source_binding_id,provider_key,purpose) '
      + "SELECT oid::bigint,rolname,$1,$2,$3,'fake-source','project' FROM pg_roles WHERE rolname=$4",
    [fixture.tenant, fixture.workspace, source.binding, projector]);
    await admin.query('UPDATE source_scan_role_scopes SET active=true WHERE role_name=$1', [projector]);
  }
  await checkSharedRowIsolation(admin, databaseUrl, { tenant: fixture.tenant, workspace: fixture.workspace,
    interest: fixture.interest, a: fixture.a.binding, b: fixture.b.binding });
  await checkJobBoundSourceRole(admin, databaseUrl, { tenant: fixture.tenant, workspace: fixture.workspace,
    interest: fixture.interest, templateBinding: fixture.a.binding });
  await checkBoundJobGeneration(admin, databaseUrl, { tenant: fixture.tenant, workspace: fixture.workspace,
    templateBinding: fixture.a.binding, unaffectedBinding: fixture.b.binding });
  const children: ChildProcess[] = [];
  const boundRoles: string[] = [];
  let workerNumber = 0;
  const start = (source: Source, mode: 'hold' | 'hold-after-projection' | 'hold-before-projection' | 'hold-before-cursor' | 'run' | 'fail' | 'stage' | 'stage-empty' | 'read-staged' | 'stage-run' | 'project-shared' | 'project-independent' | 'project-conflict' | 'project-progress' | 'project-batch' | 'capture-only', existingJob?: string) => {
    const job = existingJob ?? randomUUID();
    const label = `${++workerNumber} ${source.role} ${mode}`;
    const startedAt = Date.now();
    console.info(`Synthetic scoped worker: ${label}`);
    const child = spawn(process.execPath, ['-r', 'ts-node/register', '-r', 'tsconfig-paths/register',
      'test/e2e/support/source-role-worker-child.ts'], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: {
      PATH: process.env.PATH, SOURCE_ISOLATION_TEST_DATABASE_URL: databaseUrl,
      SOURCE_ISOLATION_TEST_PG_ROOT: process.env.SOURCE_ISOLATION_TEST_PG_ROOT,
      SOURCE_ROLE_WORKER_FIXTURE: JSON.stringify({ tenant: fixture.tenant, workspace: fixture.workspace,
        interest: fixture.interest, binding: source.binding, policy: source.policy,
        role: mode.startsWith('project-') ? source.role.replace('source_worker_', 'source_projector_') : source.role, mode, job }),
      TS_NODE_TRANSPILE_ONLY: 'true', TS_NODE_COMPILER_OPTIONS: '{"rootDir":"."}', NODE_ENV: 'test',
    } });
    children.push(child);
    const messages: Message[] = [];
    const waiting: Array<(message: Message) => void> = [];
    child.on('message', (message: Message) => {
      console.info(`Synthetic scoped worker message: ${label} ${message.kind} +${Date.now() - startedAt}ms`);
      const resolve = waiting.shift();
      if (resolve) resolve(message); else messages.push(message);
    });
    let launchError: Error | undefined;
    const exited = new Promise<number | null>((resolve) => {
      child.once('exit', (code) => {
        console.info(`Synthetic scoped worker exit: ${label} ${code} +${Date.now() - startedAt}ms`);
        resolve(code);
      });
      child.once('error', (error) => { launchError = error; resolve(null); });
    });
    const receive = async (): Promise<Message> => {
      const existing = messages.shift();
      if (existing) return existing;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let waiter: ((message: Message) => void) | undefined;
      try {
        return await Promise.race([
          new Promise<Message>((resolve) => { waiter = resolve; waiting.push(resolve); }),
          exited.then(() => { throw new Error(`Synthetic worker ${label} exited before reporting`, { cause: launchError }); }),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`Synthetic worker ${label} timed out`)), 15_000); }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
        if (waiter !== undefined) {
          const index = waiting.indexOf(waiter);
          if (index >= 0) waiting.splice(index, 1);
        }
      }
    };
    const waitForExit = async (): Promise<number | null> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([exited, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Synthetic worker ${label} did not exit`)), 15_000);
        })]);
      } finally { if (timer) clearTimeout(timer); }
    };
    return { child, receive, get exited() { return waitForExit(); }, job };
  };
  try {
    const a = start(fixture.a, 'hold');
    expect(await a.receive()).toEqual({ kind: 'held' });
    const overlap = start(fixture.a, 'run');
    expect(await overlap.receive()).toEqual({ kind: 'rejected', leaseHeld: true });
    expect(await overlap.exited).toBe(0);
    // A long-lived authorized transaction holds A's authority, binding and
    // shared catalog row. B's compatible authority checks must still proceed.
    const authorityUrl = new URL(databaseUrl);
    authorityUrl.username = fixture.a.role;
    const authority = new Client({ connectionString: authorityUrl.toString() });
    await authority.connect();
    await authority.query('BEGIN');
    await authority.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true)",
      [fixture.tenant, fixture.workspace]);
    expect((await authority.query('SELECT public.source_scan_scope_matches($1,$2,$3,$4) AS allowed',
      [fixture.tenant, fixture.workspace, fixture.a.binding, 'fake-source'])).rows).toEqual([{ allowed: true }]);
    const writer = new Client({ connectionString: databaseUrl });
    const monitor = new Client({ connectionString: databaseUrl });
    const bProbeUrl = new URL(databaseUrl);
    bProbeUrl.username = fixture.b.role;
    const bProbe = new Client({ connectionString: bProbeUrl.toString() });
    await writer.connect();
    await monitor.connect();
    await bProbe.connect();
    const catalog = (await admin.query<{ id: string }>('SELECT source_catalog_entry_id AS id FROM source_bindings WHERE id=$1',
      [fixture.a.binding])).rows[0]!.id;
    const writerPid = (await writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
    const pendingCatalogEdit = writer.query("UPDATE source_catalog_entries SET display_name='Synthetic renamed' WHERE id=$1", [catalog])
      .then(() => null, (error: unknown) => error);
    let updateError: unknown;
    try {
      let waiting = false;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const state = await monitor.query<{ wait: string | null }>('SELECT wait_event_type AS wait FROM pg_stat_activity WHERE pid=$1', [writerPid]);
        if (state.rows[0]?.wait === 'Lock') { waiting = true; break; }
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
      }
      expect(waiting).toBe(true);
      await bProbe.query('BEGIN');
      await bProbe.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true),"
        + "set_config('statement_timeout','1000ms',true)", [fixture.tenant, fixture.workspace]);
      expect((await bProbe.query('SELECT public.source_scan_scope_matches($1,$2,$3,$4) AS allowed',
        [fixture.tenant, fixture.workspace, fixture.b.binding, 'fake-source'])).rows).toEqual([{ allowed: true }]);
    } finally {
      await bProbe.query('ROLLBACK');
      await authority.query('ROLLBACK');
      updateError = await pendingCatalogEdit;
      await admin.query("UPDATE source_catalog_entries SET display_name='Synthetic source' WHERE id=$1", [catalog]);
      await writer.end();
      await monitor.end();
      await bProbe.end();
    }
    if (updateError !== null) throw updateError;
    await authority.query('BEGIN');
    await authority.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true)",
      [fixture.tenant, fixture.workspace]);
    expect((await authority.query('SELECT public.source_scan_scope_matches($1,$2,$3,$4) AS allowed',
      [fixture.tenant, fixture.workspace, fixture.a.binding, 'fake-source'])).rows).toEqual([{ allowed: true }]);
    const b = start(fixture.b, 'hold');
    try {
      expect(await b.receive()).toEqual({ kind: 'held' });
      // Hold an uncommitted A observation while the actual Prisma inbox adapter
      // commits B's observation of the same external item in another process.
      const aUrl = new URL(databaseUrl);
      aUrl.username = fixture.a.role;
      const stageA = new Client({ connectionString: aUrl.toString() });
      await stageA.connect();
      try {
        await stageA.query('BEGIN');
        await stageA.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true)",
          [fixture.tenant, fixture.workspace]);
        await stageA.query('SAVEPOINT plaintext_cursor');
        await expect(stageA.query('INSERT INTO source_observation_batches(id,tenant_id,workspace_id,source_binding_id,scan_job_id,provider_key,observed_at,item_count,payload_digest,fetch_evidence,cursor_envelope) '
          + "VALUES ($1,$2,$3,$4,$5,'fake-source',now(),0,$6,$7,$8)",
        [randomUUID(), fixture.tenant, fixture.workspace, fixture.a.binding, a.job, '0'.repeat(64), {}, { baseCursor: 'synthetic-cursor' }]))
          .rejects.toMatchObject({ code: '23514' });
        await stageA.query('ROLLBACK TO SAVEPOINT plaintext_cursor');
        const forgedEpoch = randomUUID();
        const assigned = await stageA.query<{ binding_epoch: string; catalog_epoch: string; profile_epoch: string }>(
          'INSERT INTO source_observation_batches(id,tenant_id,workspace_id,source_binding_id,scan_job_id,provider_key,observed_at,item_count,payload_digest,binding_epoch,catalog_epoch,profile_epoch) '
          + 'VALUES ($1,$2,$3,$4,$5,$6,$7,1,$8,$9,$9,$9) RETURNING binding_epoch,catalog_epoch,profile_epoch',
        [randomUUID(), fixture.tenant, fixture.workspace, fixture.a.binding, a.job, 'fake-source',
          new Date('2026-12-01T00:00:01Z'), '0'.repeat(64), forgedEpoch]);
        expect(Object.values(assigned.rows[0]!)).not.toContain(forgedEpoch);
        await stageA.query('SAVEPOINT forged_provider');
        await expect(stageA.query('INSERT INTO source_observation_inbox(id,tenant_id,workspace_id,source_binding_id,scan_job_id,provider_key,'
          + 'external_id,observed_at,payload) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [randomUUID(), fixture.tenant, fixture.workspace, fixture.a.binding, a.job, 'wrong-provider',
          'forged-synthetic-item', new Date('2026-12-01T00:00:01Z'), { title: 'Synthetic' }]))
          .rejects.toMatchObject({ code: '23514' });
        await stageA.query('ROLLBACK TO SAVEPOINT forged_provider');
        await stageA.query('INSERT INTO source_observation_inbox(id,tenant_id,workspace_id,source_binding_id,scan_job_id,provider_key,'
          + 'external_id,observed_at,payload) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [randomUUID(), fixture.tenant, fixture.workspace, fixture.a.binding, a.job, 'fake-source',
          'same-synthetic-item', new Date('2026-12-01T00:00:01Z'), { title: 'A uncommitted' }]);
        // The write holds its own admission until commit or rollback. The
        // second source below must remain able to stage while this is held.
        const revoker = new Client({ connectionString: databaseUrl });
        await revoker.connect();
        try {
          await revoker.query('BEGIN');
          await revoker.query("SET LOCAL lock_timeout='250ms'");
          await expect(revoker.query('DELETE FROM source_scan_admissions WHERE scan_job_id=$1', [a.job]))
            .rejects.toMatchObject({ code: '55P03' });
          await revoker.query('ROLLBACK');
        } finally { await revoker.end(); }
        const stager = start(fixture.b, 'stage', b.job);
        expect(await stager.receive()).toEqual({ kind: 'staged', mismatchRejected: true, subsetRejected: true, supersetRejected: true, contextRejected: true, evidenceRejected: true, verifiedCount: 1 });
        expect(await stager.exited).toBe(0);
        const persisted = await admin.query('SELECT source_binding_id,external_id,payload FROM source_observation_inbox '
          + 'WHERE tenant_id=$1 AND scan_job_id=$2', [fixture.tenant, b.job]);
        expect(persisted.rows).toHaveLength(1);
        const batch = await admin.query('SELECT item_count,payload_digest,sealed FROM source_observation_batches WHERE tenant_id=$1 AND scan_job_id=$2',
          [fixture.tenant, b.job]);
        expect(batch.rows).toHaveLength(1);
        expect(batch.rows[0]).toMatchObject({ item_count: 1, sealed: true, payload_digest: expect.stringMatching(/^[0-9a-f]{64}$/) });
        expect(persisted.rows[0]).toMatchObject({ source_binding_id: fixture.b.binding, external_id: 'same-synthetic-item' });
        expect(JSON.stringify(persisted.rows)).not.toContain('fixture-secret-value');
        const bUrl = new URL(databaseUrl);
        bUrl.username = fixture.b.role;
        const afterSeal = new Client({ connectionString: bUrl.toString() });
        await afterSeal.connect();
        try {
          await afterSeal.query('BEGIN');
          await afterSeal.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true)",
            [fixture.tenant, fixture.workspace]);
          await expect(afterSeal.query('INSERT INTO source_observation_inbox(id,tenant_id,workspace_id,source_binding_id,scan_job_id,provider_key,'
            + 'external_id,observed_at,payload) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
          [randomUUID(), fixture.tenant, fixture.workspace, fixture.b.binding, b.job, 'fake-source',
            'late-synthetic-item', new Date('2026-12-01T00:00:01Z'), { title: 'Late' }])).rejects.toMatchObject({ code: '23514' });
          await afterSeal.query('ROLLBACK');
        } finally { await afterSeal.end(); }
        const notPublished = await admin.query('SELECT '
          + '(SELECT count(*)::int FROM cursor_checkpoints WHERE tenant_id=$1 AND source_binding_id=$2) AS cursors, '
          + '(SELECT count(*)::int FROM feed_items WHERE tenant_id=$1 AND source_binding_id=$2) AS posts',
        [fixture.tenant, fixture.b.binding]);
        expect(notPublished.rows).toEqual([{ cursors: 0, posts: 0 }]);
        expect((await stageA.query('SELECT id FROM source_observation_inbox WHERE scan_job_id=$1', [b.job])).rows).toEqual([]);
        expect((await stageA.query('UPDATE source_observation_inbox SET payload=$1 WHERE scan_job_id=$2', [{}, a.job])).rowCount).toBe(0);
        expect((await stageA.query('DELETE FROM source_observation_inbox WHERE scan_job_id=$1', [a.job])).rowCount).toBe(0);
        await stageA.query('ROLLBACK');
        const afterRollback = await admin.query('SELECT source_binding_id FROM source_observation_inbox '
          + 'WHERE tenant_id=$1 AND scan_job_id IN ($2,$3)', [fixture.tenant, a.job, b.job]);
        expect(afterRollback.rows).toEqual([{ source_binding_id: fixture.b.binding }]);
      } finally { await stageA.end(); }
      await checkObservationSealRace(admin, databaseUrl, { tenant: fixture.tenant, workspace: fixture.workspace,
        binding: fixture.a.binding, job: a.job, role: fixture.a.role });
      const empty = start(fixture.a, 'stage-empty', a.job);
      expect(await empty.receive()).toEqual({ kind: 'empty-staged', changedRejected: true, verifiedCount: 0 });
      expect(await empty.exited).toBe(0);
      expect((await admin.query('SELECT item_count FROM source_observation_batches WHERE scan_job_id=$1', [a.job])).rows)
        .toEqual([{ item_count: 0 }]);
      b.child.send('resume');
      expect(await b.receive()).toEqual({ kind: 'succeeded', fetched: 1, projected: 1 });
      expect(await b.exited).toBe(0);
      expect((await admin.query('SELECT id FROM source_scan_admissions WHERE scan_job_id=$1', [b.job])).rows).toEqual([]);
      const reader = start(fixture.b, 'read-staged', b.job);
      expect(await reader.receive()).toEqual({ kind: 'read-staged', verifiedCount: 1 });
      expect(await reader.exited).toBe(0);
      const afterReleaseUrl = new URL(databaseUrl);
      afterReleaseUrl.username = fixture.b.role;
      const afterRelease = new Client({ connectionString: afterReleaseUrl.toString() });
      await afterRelease.connect();
      try {
        await afterRelease.query('BEGIN');
        await afterRelease.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true)",
          [fixture.tenant, fixture.workspace]);
        expect((await afterRelease.query('SELECT id FROM source_observation_batches WHERE scan_job_id=$1', [a.job])).rows).toEqual([]);
        expect((await afterRelease.query('SELECT id FROM source_observation_inbox WHERE scan_job_id=$1', [a.job])).rows).toEqual([]);
        await expect(afterRelease.query('INSERT INTO source_observation_batches(id,tenant_id,workspace_id,source_binding_id,scan_job_id,provider_key,observed_at,item_count,payload_digest) '
          + "VALUES ($1,$2,$3,$4,$5,'fake-source',now(),0,$6)",
        [randomUUID(), fixture.tenant, fixture.workspace, fixture.b.binding, randomUUID(), '0'.repeat(64)]))
          .rejects.toMatchObject({ code: '42501' });
        await afterRelease.query('ROLLBACK');
      } finally { await afterRelease.end(); }
    } finally {
      await authority.query('ROLLBACK');
      await authority.end();
    }
    const cursors = await admin.query('SELECT source_binding_id FROM cursor_checkpoints '
      + "WHERE tenant_id=$1 AND source_binding_id IN ($2,$3) AND provider_key='fake-source'", [fixture.tenant, fixture.a.binding, fixture.b.binding]);
    expect(cursors.rows).toEqual([{ source_binding_id: fixture.b.binding }]);
    const wrongProviderCursor = randomUUID();
    await admin.query('INSERT INTO cursor_checkpoints(id,tenant_id,workspace_id,source_binding_id,provider_key,cursor_payload,updated_at) '
      + "VALUES ($1,$2,$3,$4,'wrong-provider','{\"cursor\":\"synthetic\"}',now())",
    [wrongProviderCursor, fixture.tenant, fixture.workspace, fixture.a.binding]);
    const memoryA = randomUUID(), memoryB = randomUUID(), memoryFuture = randomUUID(), memoryRefreshed = randomUUID();
    for (const [id, binding, expiry] of [[memoryA, fixture.a.binding, -3600],
      [memoryB, fixture.b.binding, -3600], [memoryFuture, fixture.b.binding, 3600],
      [memoryRefreshed, fixture.a.binding, -3600]]) {
      await admin.query('INSERT INTO source_candidate_memory(id,tenant_id,workspace_id,interest_id,source_binding_id,provider_key,'
        + 'provider_item_id,scope_fingerprint,fingerprint,policy_version,decision,reason_code,expires_at,first_seen_at,last_seen_at,updated_at) '
        + "VALUES ($1,$2,$3,$4,$5,'fake-source',$1::uuid::text,'fixture','fixture','fixture','processed','already_processed',"
        + "now()+($6::int * interval '1 second'),now(),now(),now())", [id, fixture.tenant, fixture.workspace, fixture.interest, binding, expiry]);
    }
    // A's role still has its admission. Check actual RLS against B's rows in
    // the same workspace, including a forged insert using A's live job id.
    const scopedUrl = new URL(databaseUrl);
    scopedUrl.username = fixture.a.role;
    const scoped = new Client({ connectionString: scopedUrl.toString() });
    await scoped.connect();
    try {
      await scoped.query('BEGIN');
      await scoped.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true)",
        [fixture.tenant, fixture.workspace]);
      expect((await scoped.query('SELECT id FROM cursor_checkpoints WHERE id=$1', [wrongProviderCursor])).rows).toEqual([]);
      expect((await scoped.query("UPDATE cursor_checkpoints SET cursor_payload='{}' WHERE id=$1", [wrongProviderCursor])).rowCount).toBe(0);
      await scoped.query('SAVEPOINT forged_cursor_provider');
      await expect(scoped.query('INSERT INTO cursor_checkpoints(id,tenant_id,workspace_id,source_binding_id,provider_key,cursor_payload,updated_at) '
        + "VALUES ($1,$2,$3,$4,'another-provider','{}',now())", [randomUUID(), fixture.tenant, fixture.workspace, fixture.a.binding]))
        .rejects.toMatchObject({ code: '42501' });
      await scoped.query('ROLLBACK TO SAVEPOINT forged_cursor_provider');
      expect((await scoped.query('SELECT id FROM source_candidate_memory WHERE id=$1', [memoryA])).rows).toEqual([{ id: memoryA }]);
      expect((await scoped.query('SELECT id FROM source_candidate_memory WHERE id=$1', [memoryB])).rows).toEqual([]);
      expect((await scoped.query('DELETE FROM source_candidate_memory WHERE id=$1', [memoryB])).rowCount).toBe(0);
      await scoped.query('SAVEPOINT forged_candidate_provider');
      await expect(scoped.query('INSERT INTO source_candidate_memory(id,tenant_id,workspace_id,interest_id,source_binding_id,provider_key,'
        + 'provider_item_id,scope_fingerprint,fingerprint,policy_version,decision,reason_code,expires_at,first_seen_at,last_seen_at,updated_at) '
        + "VALUES ($1,$2,$3,$4,$5,'wrong-provider','item','fixture','fixture','fixture','processed','already_processed',now(),now(),now(),now())",
      [randomUUID(), fixture.tenant, fixture.workspace, fixture.interest, fixture.a.binding]))
        .rejects.toMatchObject({ code: '42501' });
      await scoped.query('ROLLBACK TO SAVEPOINT forged_candidate_provider');
      await scoped.query('SAVEPOINT forbidden_owner');
      await expect(scoped.query('SET LOCAL ROLE social_monitor_public_schema_owner')).rejects.toMatchObject({ code: '42501' });
      await scoped.query('ROLLBACK TO SAVEPOINT forbidden_owner');
      await scoped.query('SAVEPOINT forbidden_purge');
      await expect(scoped.query('SELECT public.purge_expired_source_candidate_memory(now(),1)'))
        .rejects.toMatchObject({ code: '42501' });
      await scoped.query('ROLLBACK TO SAVEPOINT forbidden_purge');
      expect((await scoped.query('SELECT id FROM cursor_checkpoints WHERE tenant_id=$1 AND source_binding_id=$2',
        [fixture.tenant, fixture.b.binding])).rows).toEqual([]);
      expect((await scoped.query("UPDATE cursor_checkpoints SET cursor_payload='{}' WHERE tenant_id=$1 AND source_binding_id=$2",
        [fixture.tenant, fixture.b.binding])).rowCount).toBe(0);
      expect((await scoped.query('SELECT scan_job_id FROM scan_attempts WHERE scan_job_id=$1', [b.job])).rows).toEqual([]);
      expect((await scoped.query('DELETE FROM scan_attempts WHERE scan_job_id=$1', [b.job])).rowCount).toBe(0);
      await scoped.query('SAVEPOINT forged_attempt');
      await expect(scoped.query('INSERT INTO scan_attempts(scan_job_id,tenant_id,workspace_id,source_binding_id,started_at,updated_at) '
        + 'VALUES ($1,$2,$3,$4,now(),now())', [randomUUID(), fixture.tenant, fixture.workspace, fixture.b.binding]))
        .rejects.toMatchObject({ code: '42501' });
      await scoped.query('ROLLBACK TO SAVEPOINT forged_attempt');
      await scoped.query('SAVEPOINT forged_failure');
      await expect(scoped.query('INSERT INTO scan_failure_queue_entries(id,tenant_id,workspace_id,scan_job_id,interest_id,source_binding_id,'
        + 'scan_policy_id,provider_key,source_query,correlation_id,causation_id,attempt_number,retry_budget,failure_reason) '
        + "VALUES ($1,$2,$3,$4,$5,$6,$7,'fixture','{}','fixture','fixture',1,0,'fixture')",
      [randomUUID(), fixture.tenant, fixture.workspace, a.job, fixture.interest, fixture.b.binding, fixture.b.policy]))
        .rejects.toMatchObject({ code: '42501' });
      await scoped.query('ROLLBACK TO SAVEPOINT forged_failure');
      await scoped.query('ROLLBACK');
    } finally { await scoped.end(); }
    await checkCandidateRetentionIsolation(admin, databaseUrl, { locked: memoryA, expired: memoryB, future: memoryFuture, refreshed: memoryRefreshed });
    a.child.send('resume');
    expect(await a.receive()).toEqual({ kind: 'succeeded', fetched: 1, projected: 1 });
    expect(await a.exited).toBe(0);
    const final = await admin.query('SELECT source_binding_id FROM cursor_checkpoints '
      + "WHERE tenant_id=$1 AND source_binding_id IN ($2,$3) AND provider_key='fake-source'", [fixture.tenant, fixture.a.binding, fixture.b.binding]);
    expect(final.rows).toEqual(expect.arrayContaining([{ source_binding_id: fixture.a.binding }, { source_binding_id: fixture.b.binding }]));
    await checkScanJobAdmissionIsolation(admin, databaseUrl, fixture);

    // Exercise staging from the actual worker scan, rather than calling the
    // staging adapter directly. Both bindings observe the same provider ID.
    const beforeStagedCursor = await admin.query('SELECT updated_at FROM cursor_checkpoints '
      + "WHERE tenant_id=$1 AND source_binding_id=$2 AND provider_key='fake-source'", [fixture.tenant, fixture.b.binding]);
    const stagedA = start(fixture.a, 'stage-run');
    expect(await stagedA.receive()).toEqual({ kind: 'worker-staged' });
    const stagedB = start(fixture.b, 'stage-run');
    expect(await stagedB.receive()).toEqual({ kind: 'worker-staged' });
    const contexts = await admin.query('SELECT source_binding_id,projection_context_digest,fetch_evidence,cursor_envelope FROM source_observation_batches WHERE scan_job_id IN ($1,$2)',
      [stagedA.job, stagedB.job]);
    expect(contexts.rows).toHaveLength(2);
    for (const row of contexts.rows) {
      expect(row.projection_context_digest).toMatch(/^[0-9a-f]{64}$/);
      expect(row.fetch_evidence).toMatchObject({ schemaVersion: 1, returnedItemCount: 2, conversationUnitCount: 0,
        hasBaseCursor: true, hasNextCursor: true,
        ...(row.source_binding_id === fixture.b.binding ? { telemetryState: 'reported', telemetry: {
          collectionComplete: false, backfillPending: true, rateLimitEventCount: 1,
          paginationStopReason: 'partial_retryable_failure',
        } } : { telemetryState: 'absent' }) });
      expect(JSON.stringify(row.fetch_evidence)).not.toContain('synthetic-cursor');
      expect(row.cursor_envelope).toMatchObject({ schemaVersion: 1, algorithm: 'aes-256-gcm', keyId: 'fixture-v1' });
      expect(JSON.stringify(row.cursor_envelope)).not.toContain('synthetic-cursor');
    }
    const stagedRows = await admin.query('SELECT source_binding_id FROM source_observation_inbox '
      + "WHERE tenant_id=$1 AND scan_job_id IN ($2,$3) AND external_id='shared-staged-fixture'",
    [fixture.tenant, stagedA.job, stagedB.job]);
    expect(stagedRows.rows).toEqual(expect.arrayContaining([
      { source_binding_id: fixture.a.binding }, { source_binding_id: fixture.b.binding },
    ]));
    await seedAndCheckProjectionContext(admin, databaseUrl, { tenant: fixture.tenant, workspace: fixture.workspace,
      binding: fixture.b.binding, policy: fixture.b.policy, interest: fixture.interest, job: stagedB.job,
      projector: 'source_projector_fixture_b', otherProjector: 'source_projector_fixture_a', scanner: fixture.b.role });
    const locked = new Client({ connectionString: databaseUrl });
    await locked.connect();
    try {
      await locked.query('BEGIN');
      await locked.query('INSERT INTO source_items(id,tenant_id,workspace_id,source_binding_id,provider_key,provider_item_id,canonical_url,title,body,published_at,content_hash,observed_at,metadata) '
        + "VALUES ($1,$2,$3,$4,'fake-source','shared-staged-fixture','https://example.test/locked','Locked','Synthetic',now(),'fixture',now(),'{}')",
      [randomUUID(), fixture.tenant, fixture.workspace, fixture.a.binding]);
      const blocked = start(fixture.b, 'project-shared', stagedB.job);
      expect(await blocked.receive()).toEqual({ kind: 'project-stage-failed', lockTimeout: true });
      expect(await blocked.exited).toBe(0);
      const feedLock = new Client({ connectionString: databaseUrl });
      await feedLock.connect();
      try {
        await feedLock.query('BEGIN');
        await feedLock.query('LOCK TABLE feed_items IN ACCESS EXCLUSIVE MODE');
        const interrupted = start(fixture.b, 'project-independent', stagedB.job);
        expect(await interrupted.receive()).toEqual({ kind: 'project-stage-failed', lockTimeout: true });
        expect(await interrupted.exited).toBe(0);
        // Source persistence happened first, but feed failure must roll it back.
        expect((await admin.query('SELECT count(*)::int AS count FROM source_items WHERE tenant_id=$1 AND provider_key=$2 AND provider_item_id=$3',
          [fixture.tenant, 'fake-source', 'independent-staged-fixture'])).rows).toEqual([{ count: 0 }]);
        await feedLock.query('ROLLBACK');
      } finally { await feedLock.end(); }
      // Fail after source and feed writes, exactly at receipt insertion. All
      // three effects must roll back together.
      await admin.query("CREATE FUNCTION public.test_reject_projection_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic receipt failure'; END $$");
      await admin.query("CREATE TRIGGER test_reject_projection_receipt BEFORE INSERT ON source_observation_projections FOR EACH ROW EXECUTE FUNCTION public.test_reject_projection_receipt()");
      try {
        const receiptFailure = start(fixture.b, 'project-independent', stagedB.job);
        expect(await receiptFailure.receive()).toEqual({ kind: 'project-stage-failed', lockTimeout: false });
        expect(await receiptFailure.exited).toBe(0);
        expect((await admin.query('SELECT count(*)::int AS count FROM source_items WHERE tenant_id=$1 AND provider_item_id=$2',
          [fixture.tenant, 'independent-staged-fixture'])).rows).toEqual([{ count: 0 }]);
        expect((await admin.query('SELECT count(*)::int AS count FROM feed_items WHERE tenant_id=$1 AND canonical_url=$2',
          [fixture.tenant, 'https://example.test/independent'])).rows).toEqual([{ count: 0 }]);
        expect((await admin.query('SELECT count(*)::int AS count FROM source_observation_projections WHERE tenant_id=$1 AND scan_job_id=$2',
          [fixture.tenant, stagedB.job])).rows).toEqual([{ count: 0 }]);
      } finally {
        await admin.query('DROP TRIGGER test_reject_projection_receipt ON source_observation_projections');
        await admin.query('DROP FUNCTION public.test_reject_projection_receipt()');
      }
      // Even the first projection must match the context bound at fetch time.
      await admin.query("UPDATE outbox_events SET payload=jsonb_set(payload,'{sourceQuery,query}',to_jsonb('changed query'::text)) WHERE id=$1", [stagedB.job]);
      const changedContext = start(fixture.b, 'project-conflict', stagedB.job);
      expect(await changedContext.receive()).toEqual({ kind: 'project-stage-failed', lockTimeout: false });
      expect(await changedContext.exited).toBe(0);
      await admin.query("UPDATE outbox_events SET payload=jsonb_set(payload,'{sourceQuery,query}',to_jsonb('  synthetic query  '::text)) WHERE id=$1", [stagedB.job]);
      expect((await admin.query('SELECT count(*)::int AS count FROM source_observation_projections WHERE tenant_id=$1 AND scan_job_id=$2',
        [fixture.tenant, stagedB.job])).rows).toEqual([{ count: 0 }]);
      // Run the real batch coordinator against a locked shared source. The
      // independent item must commit despite the other item's timeout.
      const batchProjection = start(fixture.b, 'project-batch', stagedB.job);
      expect(await batchProjection.receive()).toMatchObject({ kind: 'projected-batch', attempted: 2, failed: 1,
        progress: { state: 'pending', total: 2, referenced: 1, fetchEvidenceState: 'reported',
          conversationUnitCount: 0, fetchAssessment: 'reported_incomplete' } });
      expect(await batchProjection.exited).toBe(0);
      const receipt = await admin.query('SELECT feed_item_id,source_item_id,context_digest FROM source_observation_projections '
        + 'WHERE tenant_id=$1 AND scan_job_id=$2 AND external_id=$3', [fixture.tenant, stagedB.job, 'independent-staged-fixture']);
      expect(receipt.rows).toHaveLength(1);
      expect(receipt.rows[0]).toMatchObject({ feed_item_id: expect.any(String), context_digest: expect.stringMatching(/^[0-9a-f]{64}$/) });
      const firstFeedItemId = receipt.rows[0].feed_item_id as string;
      const priorFeed = await admin.query('SELECT updated_at FROM feed_items WHERE id=$1', [firstFeedItemId]);
      const retryProjection = start(fixture.b, 'project-independent', stagedB.job);
      expect(await retryProjection.receive()).toMatchObject({ kind: 'projected-stage', feedItemId: firstFeedItemId, cursorRecovered: true,
        before: { state: 'pending', total: 2, referenced: 1 }, after: { state: 'pending', total: 2, referenced: 1, fetchEvidenceState: 'reported', conversationUnitCount: 0, fetchAssessment: 'reported_incomplete' } });
      expect(await retryProjection.exited).toBe(0);
      expect((await admin.query('SELECT updated_at FROM feed_items WHERE id=$1', [firstFeedItemId])).rows).toEqual(priorFeed.rows);
      expect((await admin.query('SELECT count(*)::int AS count FROM source_items WHERE tenant_id=$1 AND provider_key=$2 AND provider_item_id=$3',
        [fixture.tenant, 'fake-source', 'independent-staged-fixture'])).rows).toEqual([{ count: 1 }]);
      await locked.query('ROLLBACK');
      // The shared URL is already owned by another binding. A staged
      // projection must fail instead of reassigning its existing feed row.
      const foreignSource = randomUUID(), foreignFeed = randomUUID();
      const stagedUrl = await admin.query<{ url: string }>("SELECT payload->>'canonicalUrl' AS url FROM source_observation_inbox WHERE scan_job_id=$1 AND external_id=$2",
        [stagedB.job, 'shared-staged-fixture']);
      expect(stagedUrl.rows).toHaveLength(1);
      const sharedUrl = stagedUrl.rows[0]!.url;
      await admin.query('INSERT INTO source_items(id,tenant_id,workspace_id,source_binding_id,provider_key,provider_item_id,canonical_url,title,body,published_at,content_hash,observed_at,metadata) '
        + "VALUES ($1,$2,$3,$4,'fake-source','foreign-feed-fixture',$5,'Retained','Retained',now(),'fixture',now(),'{}')",
      [foreignSource, fixture.tenant, fixture.workspace, fixture.a.binding, sharedUrl]);
      await admin.query('INSERT INTO feed_items(id,tenant_id,workspace_id,interest_id,source_item_id,source_binding_id,provider_key,dedupe_key,canonical_url,title,body_preview,published_at,observed_at,updated_at) '
        + "VALUES ($1,$2,$3,$4,$5,$6,'fake-source',$7,$7,'Retained','Retained',now(),now(),now())",
      [foreignFeed, fixture.tenant, fixture.workspace, fixture.interest, foreignSource, fixture.a.binding, sharedUrl]);
      try {
        const conflict = start(fixture.b, 'project-shared', stagedB.job);
        expect(await conflict.receive()).toEqual({ kind: 'project-stage-failed', lockTimeout: false });
        expect(await conflict.exited).toBe(0);
        expect((await admin.query('SELECT source_item_id,source_binding_id,title FROM feed_items WHERE id=$1', [foreignFeed])).rows)
          .toEqual([{ source_item_id: foreignSource, source_binding_id: fixture.a.binding, title: 'Retained' }]);
        expect((await admin.query('SELECT count(*)::int AS count FROM source_items WHERE tenant_id=$1 AND provider_item_id=$2',
          [fixture.tenant, 'shared-staged-fixture'])).rows).toEqual([{ count: 0 }]);
      } finally {
        await admin.query('DELETE FROM feed_items WHERE id=$1', [foreignFeed]);
        await admin.query('DELETE FROM source_items WHERE id=$1', [foreignSource]);
      }
      const recoveredProjection = start(fixture.b, 'project-shared', stagedB.job);
      expect(await recoveredProjection.receive()).toMatchObject({ kind: 'projected-stage', feedItemId: expect.any(String), cursorRecovered: true,
        before: { state: 'pending', total: 2, referenced: 1 }, after: { state: 'items_referenced', total: 2, referenced: 2, fetchEvidenceState: 'reported', conversationUnitCount: 0, fetchAssessment: 'reported_incomplete' } });
      expect(await recoveredProjection.exited).toBe(0);
      const references = await admin.query<{ external_id: string; source_item_id: string; feed_item_id: string }>(
        'SELECT external_id,source_item_id,feed_item_id FROM source_observation_projections WHERE scan_job_id=$1', [stagedB.job]);
      const original = references.rows.find((row) => row.external_id === 'independent-staged-fixture')!;
      const wrong = references.rows.find((row) => row.external_id === 'shared-staged-fixture')!;
      // A privileged fixture corrupts a receipt with another valid post's IDs;
      // the read-only progress check must detect identity drift.
      await admin.query('UPDATE source_observation_projections SET source_item_id=$3,feed_item_id=$4 WHERE scan_job_id=$1 AND external_id=$2',
        [stagedB.job, original.external_id, wrong.source_item_id, wrong.feed_item_id]);
      try {
        const corrupt = start(fixture.b, 'project-progress', stagedB.job);
        expect(await corrupt.receive()).toEqual({ kind: 'progress-failed' });
        expect(await corrupt.exited).toBe(0);
      } finally {
        await admin.query('UPDATE source_observation_projections SET source_item_id=$3,feed_item_id=$4 WHERE scan_job_id=$1 AND external_id=$2',
          [stagedB.job, original.external_id, original.source_item_id, original.feed_item_id]);
      }
      const afterStagedCursor = await admin.query('SELECT updated_at FROM cursor_checkpoints '
        + "WHERE tenant_id=$1 AND source_binding_id=$2 AND provider_key='fake-source'", [fixture.tenant, fixture.b.binding]);
      expect(afterStagedCursor.rows).toEqual(beforeStagedCursor.rows);
    } finally { await locked.end(); }
    stagedB.child.send('resume');
    expect(await stagedB.receive()).toMatchObject({ kind: 'succeeded', fetched: 2 });
    expect(await stagedB.exited).toBe(0);
    const receiptScope = { tenant: fixture.tenant, workspace: fixture.workspace, binding: fixture.b.binding,
      job: stagedB.job, ownRole: 'source_projector_fixture_b', otherRole: 'source_projector_fixture_a', scanRole: fixture.b.role };
    await checkProjectionReceiptScope(admin, databaseUrl, receiptScope);
    await checkProjectorCannotAdmitScan(admin, databaseUrl, receiptScope);
    await expect(admin.query("UPDATE source_scan_role_scopes SET purpose='project' WHERE role_name=$1", [fixture.b.role]))
      .rejects.toMatchObject({ code: '23514' });
    stagedA.child.send('resume');
    // The legacy direct-write path now refuses the same-provider identity
    // already owned by B. Its unknown admission remains until its process
    // has exited; this fixture then removes only that synthetic admission.
    expect(await stagedA.receive()).toEqual({ kind: 'rejected', leaseHeld: false });
    expect(await stagedA.exited).toBe(0);
    expect((await admin.query('SELECT count(*)::int AS n FROM source_scan_admissions WHERE scan_job_id=$1', [stagedA.job])).rows)
      .toEqual([{ n: 1 }]);
    await admin.query('DELETE FROM scan_leases WHERE scan_job_id=$1', [stagedA.job]);
    await admin.query('DELETE FROM source_scan_admissions WHERE scan_job_id=$1', [stagedA.job]);

    // Bind each capture process to its own job-specific login. The fixture
    // grants staging privileges only; it cannot read or mutate the feed.
    const captureSources: Source[] = [
      { binding: randomUUID(), policy: randomUUID(), role: `sm_capture_${randomUUID().replaceAll('-', '')}` },
      { binding: randomUUID(), policy: randomUUID(), role: `sm_capture_${randomUUID().replaceAll('-', '')}` },
    ];
    const captureJobs = [randomUUID(), randomUUID()];
    const captureAdmissions = [randomUUID(), randomUUID()];
    for (const [index, source] of captureSources.entries()) {
      await admin.query('INSERT INTO source_bindings(id,tenant_id,workspace_id,interest_id,source_catalog_entry_id,capability_profile_version,status,config,updated_at) '
        + "SELECT $1,tenant_id,workspace_id,interest_id,source_catalog_entry_id,capability_profile_version,'ENABLED','{}',now() FROM source_bindings WHERE id=$2",
      [source.binding, fixture.a.binding]);
      await admin.query('INSERT INTO scan_policies(id,tenant_id,workspace_id,source_binding_id,interval_seconds,freshness_seconds,retry_budget,next_run_at,updated_at) '
        + 'VALUES($1,$2,$3,$4,3600,3600,0,now(),now())', [source.policy, fixture.tenant, fixture.workspace, source.binding]);
      await admin.query('INSERT INTO scan_jobs(id,tenant_id,workspace_id,source_binding_id,scan_policy_id,status,idempotency_key,requested_at,updated_at) '
        + "VALUES($1,$2,$3,$4,$5,'ENQUEUED',$6,now(),now())",
      [captureJobs[index], fixture.tenant, fixture.workspace, source.binding, source.policy, `capture-${captureJobs[index]}`]);
      const payload = { tenantId: fixture.tenant, workspaceId: fixture.workspace, scanJobId: captureJobs[index],
        interestId: fixture.interest, sourceBindingId: source.binding, scanPolicyId: source.policy,
        providerKey: 'fake-source', sourceQuery: { mode: 'search', query: 'synthetic query' } };
      await admin.query('INSERT INTO outbox_events(id,tenant_id,workspace_id,message_kind,event_type,schema_version,payload,status,correlation_id,created_at,published_at) '
        + "VALUES($1,$2,$3,'COMMAND','ingestion.scan.execute',1,$4,'PUBLISHED','fixture',now(),now())",
      [captureJobs[index], fixture.tenant, fixture.workspace, payload]);
      await admin.query(`CREATE ROLE ${source.role} LOGIN NOINHERIT NOBYPASSRLS`); boundRoles.push(source.role);
      const request = { roleName: source.role, tenantId: fixture.tenant, workspaceId: fixture.workspace,
        sourceBindingId: source.binding, providerKey: 'fake-source', scanJobId: captureJobs[index]!, admissionId: captureAdmissions[index]! };
      if (index === 0) {
        await admin.query(`GRANT SELECT ON source_items TO ${source.role}`);
        await expect(prepareCaptureRole(admin, request)).rejects.toThrow('not pristine');
        expect((await admin.query('SELECT count(*)::int AS n FROM source_scan_role_scopes WHERE role_name=$1', [source.role])).rows)
          .toEqual([{ n: 0 }]);
        await admin.query(`REVOKE SELECT ON source_items FROM ${source.role}`);
        await admin.query(`GRANT SELECT(title) ON source_items TO ${source.role}`);
        try { await expect(prepareCaptureRole(admin, request)).rejects.toThrow('not pristine'); }
        finally { await admin.query(`REVOKE SELECT(title) ON source_items FROM ${source.role}`); }
        await admin.query('CREATE SEQUENCE public.source_test_unexpected_sequence');
        try {
          await admin.query(`GRANT USAGE ON SEQUENCE public.source_test_unexpected_sequence TO ${source.role}`);
          await expect(prepareCaptureRole(admin, request)).rejects.toThrow('not pristine');
        } finally { await admin.query('DROP SEQUENCE public.source_test_unexpected_sequence'); }
        await expect(prepareCaptureRole(admin, { ...request, scanJobId: randomUUID() })).rejects.toThrow('command unavailable');
        await admin.query(`ALTER ROLE ${source.role} SET application_name='synthetic-fixture'`);
        try { await expect(prepareCaptureRole(admin, request)).rejects.toThrow('not pristine'); }
        finally { await admin.query(`ALTER ROLE ${source.role} RESET ALL`); }
        await admin.query('CREATE FUNCTION public.source_test_unsafe_function() RETURNS integer LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1 $$');
        try { await expect(prepareCaptureRole(admin, request)).rejects.toThrow('not pristine'); }
        finally { await admin.query('DROP FUNCTION public.source_test_unsafe_function()'); }
        const liveUrl = new URL(databaseUrl); liveUrl.username = source.role;
        const live = new Client({ connectionString: liveUrl.toString() });
        await live.connect();
        try { await expect(prepareCaptureRole(admin, request)).rejects.toThrow('not pristine'); }
        finally { await live.end(); }
      }
      if (index === 1) {
        await expect(prepareCaptureRole(admin, { ...request, admissionId: captureAdmissions[0]! })).rejects.toMatchObject({ code: '23505' });
        expect((await admin.query('SELECT has_table_privilege($1,$2,$3) AS allowed',
          [source.role, 'public.source_scan_admissions', 'SELECT,INSERT,UPDATE,DELETE'])).rows).toEqual([{ allowed: false }]);
      }
      await prepareCaptureRole(admin, request);
      await admin.query('UPDATE source_scan_role_scopes SET active=true WHERE role_name=$1', [source.role]);
      expect((await admin.query('SELECT has_table_privilege($1,$2,$3) AS allowed',
        [source.role, 'public.feed_items', 'SELECT,INSERT,UPDATE,DELETE'])).rows).toEqual([{ allowed: false }]);
      expect((await admin.query('SELECT has_table_privilege($1,$2,$3) AS allowed',
        [source.role, 'public.source_items', 'SELECT,INSERT,UPDATE,DELETE'])).rows).toEqual([{ allowed: false }]);
    }
    const cursorsBeforeCapture = await admin.query('SELECT source_binding_id,cursor_payload,updated_at FROM cursor_checkpoints '
      + 'WHERE tenant_id=$1 AND source_binding_id=ANY($2::uuid[]) ORDER BY source_binding_id',
    [fixture.tenant, captureSources.map(source => source.binding)]);
    const captureA = start(captureSources[0]!, 'capture-only', captureJobs[0]);
    expect(await captureA.receive()).toEqual({ kind: 'captured-only', state: 'staged', fetched: 1 });
    expect((await admin.query('SELECT id FROM source_scan_admissions WHERE scan_job_id=$1', [captureJobs[0]])).rows)
      .toEqual([{ id: captureAdmissions[0] }]);
    const captureB = start(captureSources[1]!, 'capture-only', captureJobs[1]);
    expect(await captureB.receive()).toEqual({ kind: 'captured-only', state: 'staged', fetched: 1 });
    expect((await admin.query('SELECT id FROM source_scan_admissions WHERE scan_job_id=$1', [captureJobs[1]])).rows)
      .toEqual([{ id: captureAdmissions[1] }]);
    expect((await admin.query('SELECT count(*)::int AS count FROM source_observation_batches WHERE scan_job_id=ANY($1::uuid[]) AND sealed', [captureJobs])).rows)
      .toEqual([{ count: 2 }]);
    expect((await admin.query('SELECT count(*)::int AS count FROM scan_attempts WHERE scan_job_id=ANY($1::uuid[])', [captureJobs])).rows)
      .toEqual([{ count: 0 }]);
    expect((await admin.query('SELECT count(*)::int AS count FROM source_items WHERE tenant_id=$1 AND provider_item_id=ANY($2::text[])',
      [fixture.tenant, captureJobs.map(job => `synthetic-${job}`)])).rows).toEqual([{ count: 0 }]);
    expect((await admin.query('SELECT count(*)::int AS count FROM feed_items WHERE tenant_id=$1 AND canonical_url=ANY($2::text[])',
      [fixture.tenant, captureJobs.map(job => `https://example.test/${job}`)])).rows).toEqual([{ count: 0 }]);
    expect((await admin.query('SELECT source_binding_id,cursor_payload,updated_at FROM cursor_checkpoints '
      + 'WHERE tenant_id=$1 AND source_binding_id=ANY($2::uuid[]) ORDER BY source_binding_id',
    [fixture.tenant, captureSources.map(source => source.binding)])).rows).toEqual(cursorsBeforeCapture.rows);
    for (const capture of [captureA, captureB]) {
      capture.child.send('resume');
      expect(await capture.receive()).toEqual({ kind: 'capture-released' });
      expect(await capture.exited).toBe(0);
    }
    expect((await admin.query('SELECT active,retired_at IS NOT NULL AS retired FROM source_scan_role_scopes WHERE role_name=ANY($1::text[])',
      [boundRoles])).rows).toEqual([{ active: false, retired: true }, { active: false, retired: true }]);

    // Stop A after fetch but before native source persistence, then remove its
    // synthetic admission. Another source must still complete independently.
    const beforeNative = start(fixture.a, 'hold');
    expect(await beforeNative.receive()).toEqual({ kind: 'held' });
    await admin.query('DELETE FROM source_scan_admissions WHERE tenant_id=$1 AND source_binding_id=$2 AND scan_job_id=$3',
      [fixture.tenant, fixture.a.binding, beforeNative.job]);
    const otherDuringFetch = start(fixture.b, 'run');
    expect(await otherDuringFetch.receive()).toMatchObject({ kind: 'succeeded', fetched: 1 });
    expect(await otherDuringFetch.exited).toBe(0);
    beforeNative.child.send('resume');
    expect(await beforeNative.receive()).toEqual({ kind: 'rejected', leaseHeld: false });
    expect(await beforeNative.exited).toBe(0);
    expect((await admin.query('SELECT id FROM source_items WHERE tenant_id=$1 AND provider_key=$2 AND provider_item_id=$3',
      [fixture.tenant, 'fake-source', `synthetic-${beforeNative.job}`])).rows).toEqual([]);
    await admin.query('DELETE FROM scan_leases WHERE tenant_id=$1 AND scan_job_id=$2', [fixture.tenant, beforeNative.job]);

    // Stop A after its source item is durable but before feed projection.
    // Revocation must prevent A's feed write while B continues normally.
    const beforeProjection = start(fixture.a, 'hold-before-projection');
    expect(await beforeProjection.receive()).toEqual({ kind: 'projection-held' });
    const savedSource = await admin.query('SELECT id FROM source_items WHERE tenant_id=$1 AND provider_key=$2 AND provider_item_id=$3',
      [fixture.tenant, 'fake-source', `synthetic-${beforeProjection.job}`]);
    expect(savedSource.rows).toHaveLength(1);
    await admin.query('DELETE FROM source_scan_admissions WHERE tenant_id=$1 AND source_binding_id=$2 AND scan_job_id=$3',
      [fixture.tenant, fixture.a.binding, beforeProjection.job]);
    const otherDuringProjection = start(fixture.b, 'run');
    expect(await otherDuringProjection.receive()).toMatchObject({ kind: 'succeeded', fetched: 1 });
    expect(await otherDuringProjection.exited).toBe(0);
    beforeProjection.child.send('resume');
    expect(await beforeProjection.receive()).toEqual({ kind: 'rejected', leaseHeld: false });
    expect(await beforeProjection.exited).toBe(0);
    expect((await admin.query('SELECT id FROM feed_items WHERE tenant_id=$1 AND source_item_id=$2',
      [fixture.tenant, savedSource.rows[0]!.id])).rows).toEqual([]);
    await admin.query('DELETE FROM scan_leases WHERE tenant_id=$1 AND scan_job_id=$2', [fixture.tenant, beforeProjection.job]);

    // Simulate an unsafe revocation while a real scoped worker is paused at
    // cursor persistence. The old writer must not advance its checkpoint.
    const priorGuarded = await admin.query('SELECT updated_at FROM cursor_checkpoints '
      + "WHERE tenant_id=$1 AND source_binding_id=$2 AND provider_key='fake-source'", [fixture.tenant, fixture.a.binding]);
    const guarded = start(fixture.a, 'hold-before-cursor');
    expect(await guarded.receive()).toEqual({ kind: 'cursor-held' });
    await admin.query('DELETE FROM source_scan_admissions WHERE tenant_id=$1 AND source_binding_id=$2 AND scan_job_id=$3',
      [fixture.tenant, fixture.a.binding, guarded.job]);
    const otherDuringRevocation = start(fixture.b, 'run');
    expect(await otherDuringRevocation.receive()).toMatchObject({ kind: 'succeeded', fetched: 1 });
    expect(await otherDuringRevocation.exited).toBe(0);
    guarded.child.send('resume');
    expect(await guarded.receive()).toEqual({ kind: 'rejected', leaseHeld: false });
    expect(await guarded.exited).toBe(0);
    expect((await admin.query('SELECT updated_at FROM cursor_checkpoints '
      + "WHERE tenant_id=$1 AND source_binding_id=$2 AND provider_key='fake-source'", [fixture.tenant, fixture.a.binding])).rows)
      .toEqual(priorGuarded.rows);
    await admin.query('DELETE FROM scan_leases WHERE tenant_id=$1 AND scan_job_id=$2', [fixture.tenant, guarded.job]);

    // Kill A after real source and feed writes commit but before its cursor is
    // advanced. Preserve its admission; it is not safe to infer no effects.
    const beforeCrash = await admin.query('SELECT '
      + '(SELECT count(*)::int FROM feed_items WHERE tenant_id=$1 AND source_binding_id=$2) AS projected, '
      + "(SELECT updated_at FROM cursor_checkpoints WHERE tenant_id=$1 AND source_binding_id=$2 AND provider_key='fake-source') AS checkpoint",
    [fixture.tenant, fixture.a.binding]);
    const dying = start(fixture.a, 'hold-after-projection');
    expect(await dying.receive()).toEqual({ kind: 'projected-and-held' });
    const afterProjection = await admin.query('SELECT '
      + '(SELECT count(*)::int FROM feed_items WHERE tenant_id=$1 AND source_binding_id=$2) AS projected, '
      + "(SELECT updated_at FROM cursor_checkpoints WHERE tenant_id=$1 AND source_binding_id=$2 AND provider_key='fake-source') AS checkpoint",
    [fixture.tenant, fixture.a.binding]);
    expect(afterProjection.rows[0]!.projected).toBe(beforeCrash.rows[0]!.projected + 1);
    expect(afterProjection.rows[0]!.checkpoint).toEqual(beforeCrash.rows[0]!.checkpoint);
    dying.child.kill('SIGKILL');
    expect(await dying.exited).toBeNull();
    expect(dying.child.signalCode).toBe('SIGKILL');
    const retained = await admin.query('SELECT source_binding_id FROM source_scan_admissions '
      + 'WHERE tenant_id=$1 AND workspace_id=$2 AND source_binding_id=$3',
    [fixture.tenant, fixture.workspace, fixture.a.binding]);
    expect(retained.rows).toEqual([{ source_binding_id: fixture.a.binding }]);
    const refused = start(fixture.a, 'run');
    expect(await refused.receive()).toEqual({ kind: 'rejected', leaseHeld: true });
    expect(await refused.exited).toBe(0);
    const independent = start(fixture.b, 'run');
    expect(await independent.receive()).toEqual({ kind: 'succeeded', fetched: 1, projected: 1 });
    expect(await independent.exited).toBe(0);
    const retainedAfterB = await admin.query('SELECT source_binding_id FROM source_scan_admissions '
      + "WHERE tenant_id=$1 AND source_binding_id=$2 AND provider_key='fake-source'", [fixture.tenant, fixture.a.binding]);
    expect(retainedAfterB.rows).toEqual([{ source_binding_id: fixture.a.binding }]);
    const cursorAfterB = await admin.query('SELECT updated_at FROM cursor_checkpoints '
      + "WHERE tenant_id=$1 AND source_binding_id=$2 AND provider_key='fake-source'", [fixture.tenant, fixture.a.binding]);
    expect(cursorAfterB.rows[0]!.updated_at).toEqual(beforeCrash.rows[0]!.checkpoint);
    const failed = start(fixture.b, 'fail');
    expect(await failed.receive()).toEqual({ kind: 'rejected', leaseHeld: false });
    expect(await failed.exited).toBe(0);
    const recordedFailure = await admin.query('SELECT a.status, q.status AS queue_status FROM scan_attempts a '
      + 'JOIN scan_failure_queue_entries q ON q.scan_job_id=a.scan_job_id WHERE a.scan_job_id=$1', [failed.job]);
    expect(recordedFailure.rows).toEqual([{ status: 'FAILED', queue_status: 'DEAD_LETTERED' }]);
    // Revoking this generation prevents even an already-open session from
    // touching its own guarded workflow rows. Feed/source rows remain out of
    // scope of this experiment and still require independent fencing.
    const stale = new Client({ connectionString: scopedUrl.toString() });
    await stale.connect();
    try {
      await admin.query('UPDATE source_scan_role_scopes SET active=false WHERE role_name=$1', [fixture.a.role]);
      await stale.query('BEGIN');
      await stale.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true)",
        [fixture.tenant, fixture.workspace]);
      expect((await stale.query("UPDATE cursor_checkpoints SET cursor_payload='{}' WHERE tenant_id=$1 AND source_binding_id=$2",
        [fixture.tenant, fixture.a.binding])).rowCount).toBe(0);
      expect((await stale.query('DELETE FROM scan_attempts WHERE scan_job_id=$1', [dying.job])).rowCount).toBe(0);
      expect((await stale.query('SELECT id FROM source_observation_batches WHERE scan_job_id=$1', [a.job])).rows).toEqual([]);
      await stale.query('ROLLBACK');
    } finally { await stale.end(); }
    // A replacement read-only role with the same generation can recover its
    // staged data even though the original role is irreversibly retired.
    await admin.query('CREATE ROLE source_worker_recovery_a LOGIN NOINHERIT NOBYPASSRLS');
    await admin.query('GRANT USAGE ON SCHEMA public TO source_worker_recovery_a');
    await admin.query('GRANT SELECT ON source_observation_batches,source_observation_inbox TO source_worker_recovery_a');
    await admin.query('GRANT EXECUTE ON FUNCTION public.source_observation_generation_matches(uuid,uuid,uuid,text,uuid,uuid,uuid) TO source_worker_recovery_a');
    await admin.query('INSERT INTO source_scan_role_scopes(role_oid,role_name,tenant_id,workspace_id,source_binding_id,provider_key) '
      + "SELECT oid::bigint,rolname,$1,$2,$3,'fake-source' FROM pg_roles WHERE rolname='source_worker_recovery_a'",
    [fixture.tenant, fixture.workspace, fixture.a.binding]);
    await admin.query("UPDATE source_scan_role_scopes SET active=true WHERE role_name='source_worker_recovery_a'");
    const recoveryUrl = new URL(databaseUrl);
    recoveryUrl.username = 'source_worker_recovery_a';
    const recovery = new Client({ connectionString: recoveryUrl.toString() });
    await recovery.connect();
    try {
      await recovery.query('BEGIN');
      await recovery.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true)",
        [fixture.tenant, fixture.workspace]);
      expect((await recovery.query('SELECT sealed,item_count FROM source_observation_batches WHERE scan_job_id=$1', [a.job])).rows)
        .toEqual([{ sealed: true, item_count: 0 }]);
      expect((await recovery.query('SELECT id FROM source_observation_batches WHERE scan_job_id=$1', [b.job])).rows).toEqual([]);
      await expect(recovery.query('DELETE FROM source_observation_batches WHERE scan_job_id=$1', [a.job]))
        .rejects.toMatchObject({ code: '42501' });
      await recovery.query('ROLLBACK');
    } finally { await recovery.end(); }
    // A changed-and-restored catalog must not silently revive an old role.
    // A role provisioned before a catalog generation change must not become
    // active afterward, even if the provider text is changed back.
    await admin.query('CREATE ROLE source_worker_stale_pending LOGIN NOINHERIT NOBYPASSRLS');
    await admin.query('INSERT INTO source_scan_role_scopes(role_oid,role_name,tenant_id,workspace_id,source_binding_id,provider_key) '
      + "SELECT oid::bigint,rolname,$1,$2,$3,'fake-source' FROM pg_roles WHERE rolname='source_worker_stale_pending'",
    [fixture.tenant, fixture.workspace, fixture.b.binding]);
    const oldBUrl = new URL(databaseUrl);
    oldBUrl.username = fixture.b.role;
    const oldB = new Client({ connectionString: oldBUrl.toString() });
    const staleSnapshot = new Client({ connectionString: oldBUrl.toString() });
    const projectorUrl = new URL(databaseUrl);
    projectorUrl.username = 'source_projector_fixture_b';
    const oldProjector = new Client({ connectionString: projectorUrl.toString() });
    await oldProjector.connect();
    await oldB.connect();
    await staleSnapshot.connect();
    await staleSnapshot.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    await staleSnapshot.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true)",
      [fixture.tenant, fixture.workspace]);
    await staleSnapshot.query('SELECT count(*) FROM source_catalog_entries');
    const allowedB = async () => {
      await oldB.query('BEGIN');
      try {
        await oldB.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true)",
          [fixture.tenant, fixture.workspace]);
        return (await oldB.query<{ allowed: boolean }>('SELECT public.source_scan_scope_matches($1,$2,$3,$4) AS allowed',
          [fixture.tenant, fixture.workspace, fixture.b.binding, 'fake-source'])).rows[0]!.allowed;
      } finally { await oldB.query('ROLLBACK'); }
    };
    const projectorState = async () => {
      await oldProjector.query('BEGIN');
      try {
        await oldProjector.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true)",
          [fixture.tenant, fixture.workspace]);
        const allowed = await oldProjector.query<{ allowed: boolean }>('SELECT public.source_projection_scope_matches($1,$2,$3,$4) AS allowed',
          [fixture.tenant, fixture.workspace, fixture.b.binding, 'fake-source']);
        const receipts = await oldProjector.query<{ count: number }>('SELECT count(*)::int AS count FROM source_observation_projections WHERE scan_job_id=$1',
          [stagedB.job]);
        return { allowed: allowed.rows[0]!.allowed, receipts: receipts.rows[0]!.count };
      } finally { await oldProjector.query('ROLLBACK'); }
    };
    try {
      expect(await allowedB()).toBe(true);
      expect(await projectorState()).toEqual({ allowed: true, receipts: 2 });
      const catalogEpoch = (await admin.query<{ epoch: string }>('SELECT source_authority_epoch AS epoch FROM source_catalog_entries WHERE id=$1',
        [catalog])).rows[0]!.epoch;
      await admin.query("UPDATE source_catalog_entries SET provider_key='synthetic-next' WHERE id=$1", [catalog]);
      expect(await allowedB()).toBe(false);
      expect(await projectorState()).toEqual({ allowed: false, receipts: 0 });
      // Even a caller explicitly supplying the old epoch cannot reinstate it.
      await admin.query("UPDATE source_catalog_entries SET provider_key='fake-source',source_authority_epoch=$2 WHERE id=$1", [catalog, catalogEpoch]);
      expect(await allowedB()).toBe(false);
      expect(await projectorState()).toEqual({ allowed: false, receipts: 0 });
      const staleResult = await staleSnapshot.query<{ allowed: boolean }>('SELECT public.source_scan_scope_matches($1,$2,$3,$4) AS allowed',
        [fixture.tenant, fixture.workspace, fixture.b.binding, 'fake-source']).then(
        (result) => result.rows[0]!.allowed, (error: { code?: string }) => error.code === '40001' ? false : Promise.reject(error),
      );
      expect(staleResult).toBe(false);
      await expect(admin.query("UPDATE source_scan_role_scopes SET active=true WHERE role_name='source_worker_stale_pending'"))
        .rejects.toMatchObject({ code: '23514' });
    } finally {
      await admin.query("UPDATE source_catalog_entries SET provider_key='fake-source' WHERE id=$1", [catalog]);
      await staleSnapshot.query('ROLLBACK');
      await staleSnapshot.end();
      await oldProjector.end();
      await oldB.end();
    }
    await admin.query('UPDATE source_scan_role_scopes SET active=false WHERE role_name=$1', [fixture.b.role]);
    await admin.query('CREATE ROLE source_worker_fixture_c LOGIN NOINHERIT NOBYPASSRLS');
    await admin.query('GRANT USAGE ON SCHEMA public TO source_worker_fixture_c');
    await admin.query('GRANT EXECUTE ON FUNCTION public.source_scan_scope_matches(uuid,uuid,uuid,text) TO source_worker_fixture_c');
    await admin.query('GRANT EXECUTE ON FUNCTION public.source_observation_generation_matches(uuid,uuid,uuid,text,uuid,uuid,uuid) TO source_worker_fixture_c');
    await admin.query('GRANT SELECT ON source_observation_batches,source_observation_inbox TO source_worker_fixture_c');
    await admin.query('INSERT INTO source_scan_role_scopes(role_oid,role_name,tenant_id,workspace_id,source_binding_id,provider_key) '
      + "SELECT oid::bigint,rolname,$1,$2,$3,'fake-source' FROM pg_roles WHERE rolname='source_worker_fixture_c'",
    [fixture.tenant, fixture.workspace, fixture.b.binding]);
    await admin.query("UPDATE source_scan_role_scopes SET active=true WHERE role_name='source_worker_fixture_c'");
    await expect(admin.query("UPDATE source_scan_role_scopes SET binding_epoch=gen_random_uuid() WHERE role_name='source_worker_fixture_c'"))
      .rejects.toMatchObject({ code: '23514' });
    await expect(admin.query('UPDATE source_bindings SET source_authority_epoch=gen_random_uuid() WHERE id=$1', [fixture.b.binding]))
      .rejects.toMatchObject({ code: '23514' });
    await expect(admin.query('UPDATE source_catalog_entries SET source_authority_epoch=gen_random_uuid() WHERE id=$1', [catalog]))
      .rejects.toMatchObject({ code: '23514' });
    const cUrl = new URL(databaseUrl);
    cUrl.username = 'source_worker_fixture_c';
    const c = new Client({ connectionString: cUrl.toString() });
    await c.connect();
    const allowedC = async () => {
      await c.query('BEGIN');
      try {
        await c.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true)",
          [fixture.tenant, fixture.workspace]);
        return (await c.query<{ allowed: boolean }>('SELECT public.source_scan_scope_matches($1,$2,$3,$4) AS allowed',
          [fixture.tenant, fixture.workspace, fixture.b.binding, 'fake-source'])).rows[0]!.allowed;
      } finally { await c.query('ROLLBACK'); }
    };
    try {
      expect(await allowedC()).toBe(true);
      await c.query('BEGIN');
      await c.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true)",
        [fixture.tenant, fixture.workspace]);
      // Restoring old catalog values must not make a previous generation's batch readable.
      expect((await c.query('SELECT id FROM source_observation_batches WHERE scan_job_id=$1', [b.job])).rows).toEqual([]);
      expect((await c.query('SELECT id FROM source_observation_inbox WHERE scan_job_id=$1', [b.job])).rows).toEqual([]);
      await c.query('ROLLBACK');
      const bindingEpoch = (await admin.query<{ epoch: string }>('SELECT source_authority_epoch AS epoch FROM source_bindings WHERE id=$1',
        [fixture.b.binding])).rows[0]!.epoch;
      await admin.query("UPDATE source_bindings SET status='PAUSED',source_authority_epoch=$2 WHERE id=$1", [fixture.b.binding, bindingEpoch]);
      expect(await allowedC()).toBe(false);
      await admin.query("UPDATE source_bindings SET status='ENABLED',source_authority_epoch=$2 WHERE id=$1", [fixture.b.binding, bindingEpoch]);
      expect(await allowedC()).toBe(false);
    } finally {
      await admin.query("UPDATE source_bindings SET status='ENABLED' WHERE id=$1", [fixture.b.binding]);
      await c.end();
    }
    // A mutable capability profile is authority too: changing and restoring
    // its contents must not revive the role bound to the previous generation.
    await admin.query("UPDATE source_scan_role_scopes SET active=false WHERE role_name='source_worker_fixture_c'");
    await admin.query('CREATE ROLE source_worker_fixture_d LOGIN NOINHERIT NOBYPASSRLS');
    await admin.query('GRANT USAGE ON SCHEMA public TO source_worker_fixture_d');
    await admin.query('GRANT EXECUTE ON FUNCTION public.source_scan_scope_matches(uuid,uuid,uuid,text) TO source_worker_fixture_d');
    await admin.query('INSERT INTO source_scan_role_scopes(role_oid,role_name,tenant_id,workspace_id,source_binding_id,provider_key) '
      + "SELECT oid::bigint,rolname,$1,$2,$3,'fake-source' FROM pg_roles WHERE rolname='source_worker_fixture_d'",
    [fixture.tenant, fixture.workspace, fixture.b.binding]);
    await admin.query("UPDATE source_scan_role_scopes SET active=true WHERE role_name='source_worker_fixture_d'");
    const dUrl = new URL(databaseUrl);
    dUrl.username = 'source_worker_fixture_d';
    const d = new Client({ connectionString: dUrl.toString() });
    await d.connect();
    const allowedD = async () => {
      await d.query('BEGIN');
      try {
        await d.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true)",
          [fixture.tenant, fixture.workspace]);
        return (await d.query<{ allowed: boolean }>('SELECT public.source_scan_scope_matches($1,$2,$3,$4) AS allowed',
          [fixture.tenant, fixture.workspace, fixture.b.binding, 'fake-source'])).rows[0]!.allowed;
      } finally { await d.query('ROLLBACK'); }
    };
    try {
      expect(await allowedD()).toBe(true);
      const unrelatedProfile = randomUUID();
      await admin.query('INSERT INTO capability_profiles(id,source_id,version,schema_version,config) VALUES ($1,$2,2,1,$3)',
        [unrelatedProfile, catalog, {}]);
      await admin.query('UPDATE capability_profiles SET config=$2 WHERE id=$1', [unrelatedProfile, { synthetic: true }]);
      expect(await allowedD()).toBe(true);
      await admin.query('CREATE ROLE source_worker_profile_pending LOGIN NOINHERIT NOBYPASSRLS');
      await admin.query('INSERT INTO source_scan_role_scopes(role_oid,role_name,tenant_id,workspace_id,source_binding_id,provider_key) '
        + "SELECT oid::bigint,rolname,$1,$2,$3,'fake-source' FROM pg_roles WHERE rolname='source_worker_profile_pending'",
      [fixture.tenant, fixture.workspace, fixture.b.binding]);
      const profileEpoch = (await admin.query<{ epoch: string }>('SELECT source_authority_epoch AS epoch FROM capability_profiles WHERE source_id=$1 AND version=1',
        [catalog])).rows[0]!.epoch;
      await expect(admin.query('UPDATE capability_profiles SET source_authority_epoch=gen_random_uuid() WHERE source_id=$1 AND version=1', [catalog]))
        .rejects.toMatchObject({ code: '23514' });
      await admin.query('UPDATE capability_profiles SET config=$2 WHERE source_id=$1 AND version=1', [catalog, { synthetic: true }]);
      expect(await allowedD()).toBe(false);
      await admin.query('UPDATE capability_profiles SET config=$2,source_authority_epoch=$3 WHERE source_id=$1 AND version=1',
        [catalog, {}, profileEpoch]);
      expect(await allowedD()).toBe(false);
      await expect(admin.query("UPDATE source_scan_role_scopes SET active=true WHERE role_name='source_worker_profile_pending'"))
        .rejects.toMatchObject({ code: '23514' });
    } finally { await d.end(); }
  } finally {
    await Promise.all(children.map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Synthetic worker cleanup timed out')), 5_000);
        const finish = (): void => { clearTimeout(timer); resolve(); };
        child.once('exit', finish);
        child.once('error', finish);
        child.kill('SIGKILL');
      });
    }));
    for (const role of boundRoles) await admin.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
  }
};
