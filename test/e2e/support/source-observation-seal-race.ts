import { createHash, randomUUID } from 'node:crypto';
import { Client } from 'pg';

type Scope = { tenant: string; workspace: string; binding: string; job: string; role: string };

/** Called only after the caller has verified the disposable test database. */
export const checkObservationSealRace = async (admin: Client, databaseUrl: string, scope: Scope): Promise<void> => {
  const url = new URL(databaseUrl);
  url.username = scope.role;
  const sealer = new Client({ connectionString: url.toString() });
  const writer = new Client({ connectionString: url.toString() });
  await sealer.connect();
  await writer.connect();
  try {
    for (const client of [sealer, writer]) {
      await client.query("SELECT set_config('social_monitor.tenant_id',$1,false),set_config('social_monitor.workspace_id',$2,false)",
        [scope.tenant, scope.workspace]);
    }
    const observed = new Date('2026-12-01T00:00:01Z');
    const digest = createHash('sha256').update('[]').digest('hex');
    await sealer.query('BEGIN');
    await sealer.query('INSERT INTO source_observation_batches(id,tenant_id,workspace_id,source_binding_id,scan_job_id,provider_key,observed_at,item_count,payload_digest) '
      + "VALUES ($1,$2,$3,$4,$5,'fake-source',$6,1,$7)",
    [randomUUID(), scope.tenant, scope.workspace, scope.binding, scope.job, observed, digest]);
    await expect(sealer.query('UPDATE source_observation_batches SET sealed=true WHERE scan_job_id=$1', [scope.job]))
      .rejects.toMatchObject({ code: '23514' });
    await sealer.query('ROLLBACK');
    await sealer.query('INSERT INTO source_observation_batches(id,tenant_id,workspace_id,source_binding_id,scan_job_id,provider_key,observed_at,item_count,payload_digest) '
      + "VALUES ($1,$2,$3,$4,$5,'fake-source',$6,0,$7)",
    [randomUUID(), scope.tenant, scope.workspace, scope.binding, scope.job, observed, digest]);
    await sealer.query('BEGIN');
    await expect(sealer.query('UPDATE source_observation_batches SET sealed=true,projection_context_digest=$2 WHERE scan_job_id=$1',
      [scope.job, '0'.repeat(64)])).rejects.toMatchObject({ code: '23514' });
    await sealer.query('ROLLBACK');
    await sealer.query('BEGIN');
    await expect(sealer.query('UPDATE source_observation_batches SET sealed=true,fetch_evidence=$2 WHERE scan_job_id=$1',
      [scope.job, {}])).rejects.toMatchObject({ code: '23514' });
    await sealer.query('ROLLBACK');
    await sealer.query('BEGIN');
    await expect(sealer.query('UPDATE source_observation_batches SET sealed=true,cursor_envelope=$2 WHERE scan_job_id=$1',
      [scope.job, { ciphertext: 'fixture' }])).rejects.toMatchObject({ code: '23514' });
    await sealer.query('ROLLBACK');
    await sealer.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    await expect(sealer.query('UPDATE source_observation_batches SET sealed=true WHERE scan_job_id=$1', [scope.job]))
      .rejects.toMatchObject({ code: '23514' });
    await sealer.query('ROLLBACK');
    const waitForLock = async (pid: number) => {
      let waiting = false;
      for (let attempt = 0; attempt < 40 && !waiting; attempt += 1) {
        const state = await admin.query<{ wait: string | null }>('SELECT wait_event_type AS wait FROM pg_stat_activity WHERE pid=$1', [pid]);
        waiting = state.rows[0]?.wait === 'Lock';
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(waiting).toBe(true);
    };
    const insert = () => writer.query('INSERT INTO source_observation_inbox(id,tenant_id,workspace_id,source_binding_id,scan_job_id,provider_key,external_id,observed_at,payload) '
      + "VALUES ($1,$2,$3,$4,$5,'fake-source','late',$6,$7)",
    [randomUUID(), scope.tenant, scope.workspace, scope.binding, scope.job, observed, {}]);
    await writer.query('BEGIN');
    await insert();
    await sealer.query('BEGIN');
    await sealer.query("SET LOCAL statement_timeout='5s'");
    const sealPid = (await sealer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
    const sealing = sealer.query('UPDATE source_observation_batches SET sealed=true WHERE scan_job_id=$1', [scope.job]);
    await waitForLock(sealPid);
    await writer.query('COMMIT');
    await expect(sealing).rejects.toMatchObject({ code: '23514' });
    await sealer.query('ROLLBACK');
    // Test-cluster administrator removes the deliberately inconsistent fixture.
    await admin.query('DELETE FROM source_observation_inbox WHERE scan_job_id=$1', [scope.job]);
    await sealer.query('BEGIN');
    await sealer.query('UPDATE source_observation_batches SET sealed=true WHERE scan_job_id=$1', [scope.job]);
    await writer.query('BEGIN');
    await writer.query("SET LOCAL statement_timeout='5s'");
    const writerPid = (await writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
    const pending = insert().then(() => 'inserted', (error: { code?: string }) => error.code);
    await waitForLock(writerPid);
    // A writer waiting on the batch and a revoker waiting on the admission
    // must both drain after sealing; this exercises their combined lock order.
    const revoker = new Client({ connectionString: databaseUrl });
    await revoker.connect();
    try {
      await revoker.query('BEGIN');
      await revoker.query("SET LOCAL statement_timeout='5s'");
      const revokerPid = (await revoker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
      const revocation = revoker.query('DELETE FROM source_scan_admissions WHERE scan_job_id=$1', [scope.job])
        .then((result) => ({ result }), (error: unknown) => ({ error }));
      await waitForLock(revokerPid);
      await sealer.query('COMMIT');
      expect(await pending).toBe('23514');
      await writer.query('ROLLBACK');
      expect(await revocation).toMatchObject({ result: { rowCount: 1 } });
      await revoker.query('ROLLBACK');
    } finally { await revoker.end(); }
    expect((await admin.query('SELECT count(*)::int AS count FROM source_observation_inbox WHERE scan_job_id=$1', [scope.job])).rows)
      .toEqual([{ count: 0 }]);
  } finally {
    await sealer.query('ROLLBACK').catch(() => {});
    await writer.query('ROLLBACK').catch(() => {});
    await sealer.end();
    await writer.end();
  }
};
