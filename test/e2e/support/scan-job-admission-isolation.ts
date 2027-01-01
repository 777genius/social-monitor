import { randomUUID } from 'node:crypto';
import { Client } from 'pg';

type Source = { readonly binding: string; readonly policy: string; readonly role: string };
type Fixture = { readonly tenant: string; readonly workspace: string; readonly a: Source; readonly b: Source };

/** Runs only inside the caller's independently verified disposable cluster. */
export async function checkScanJobAdmissionIsolation(admin: Client, databaseUrl: string, fixture: Fixture): Promise<void> {
  const aJob = randomUUID(), bJob = randomUUID(), aAdmission = randomUUID(), bAdmission = randomUUID();
  const connectAs = (role: string) => { const url = new URL(databaseUrl); url.username = role; return new Client({ connectionString: url.toString() }); };
  const a = connectAs(fixture.a.role), b = connectAs(fixture.b.role), revoker = new Client({ connectionString: databaseUrl });
  let aConnected = false, bConnected = false, revokerConnected = false;
  let aOpen = false, bOpen = false, pending: Promise<'deleted' | 'failed'> | undefined, timer: NodeJS.Timeout | undefined;
  try {
    for (const [source, job, admission] of [[fixture.a, aJob, aAdmission], [fixture.b, bJob, bAdmission]] as const) {
      await admin.query('INSERT INTO scan_jobs(id,tenant_id,workspace_id,source_binding_id,scan_policy_id,status,idempotency_key,requested_at,updated_at) '
        + "VALUES ($1,$2,$3,$4,$5,'ENQUEUED',$6,now(),now())",
      [job, fixture.tenant, fixture.workspace, source.binding, source.policy, `synthetic-${job}`]);
      await admin.query('INSERT INTO source_scan_admissions(id,tenant_id,workspace_id,source_binding_id,provider_key,scan_job_id,acquired_at) '
        + "VALUES ($1,$2,$3,$4,'fake-source',$5,now())", [admission, fixture.tenant, fixture.workspace, source.binding, job]);
    }
    await a.connect(); aConnected = true;
    await b.connect(); bConnected = true;
    await revoker.connect(); revokerConnected = true;
    const begin = async (client: Client) => {
      await client.query('BEGIN');
      await client.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true)",
        [fixture.tenant, fixture.workspace]);
    };
    // Exercise the policy path before reading any job: its own write must
    // retain admission authority and must not be movable to another binding.
    await begin(a); aOpen = true;
    expect((await a.query('UPDATE scan_policies SET freshness_seconds=freshness_seconds WHERE id=$1 RETURNING id',
      [fixture.a.policy])).rows).toEqual([{ id: fixture.a.policy }]);
    await a.query('SAVEPOINT wrong_binding');
    await expect(a.query('UPDATE scan_policies SET source_binding_id=$1 WHERE id=$2', [fixture.b.binding, fixture.a.policy]))
      .rejects.toMatchObject({ code: '42501' });
    await a.query('ROLLBACK TO SAVEPOINT wrong_binding');
    const revokePid = (await revoker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
    pending = revoker.query('DELETE FROM source_scan_admissions WHERE id=$1', [aAdmission])
      .then((result) => result.rowCount === 1 ? 'deleted' as const : 'failed' as const, () => 'failed' as const);
    await waitForLock(admin, revokePid);
    await begin(b); bOpen = true;
    const independentPolicy = b.query('UPDATE scan_policies SET freshness_seconds=freshness_seconds WHERE id=$1 RETURNING id', [fixture.b.policy]);
    const policyDeadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Independent policy write stalled')), 4_000); });
    expect((await Promise.race([independentPolicy, policyDeadline])).rows).toEqual([{ id: fixture.b.policy }]);
    clearTimeout(timer); timer = undefined;
    await b.query('COMMIT'); bOpen = false;
    await a.query('COMMIT'); aOpen = false;
    expect(await pending).toBe('deleted'); pending = undefined;
    await admin.query('INSERT INTO source_scan_admissions(id,tenant_id,workspace_id,source_binding_id,provider_key,scan_job_id,acquired_at) '
      + "VALUES ($1,$2,$3,$4,'fake-source',$5,now())", [aAdmission, fixture.tenant, fixture.workspace, fixture.a.binding, aJob]);
    await begin(a); aOpen = true;
    expect((await a.query('SELECT id FROM scan_jobs WHERE id=$1', [aJob])).rows).toEqual([{ id: aJob }]);
    expect((await a.query('SELECT id FROM scan_jobs WHERE id=$1', [bJob])).rows).toEqual([]);
    expect((await a.query('UPDATE scan_jobs SET failure_reason=$1 WHERE id=$2', ['synthetic', bJob])).rowCount).toBe(0);
    expect((await a.query('SELECT id FROM scan_policies WHERE id=$1', [fixture.b.policy])).rows).toEqual([]);
    expect((await a.query('UPDATE scan_policies SET freshness_seconds=1 WHERE id=$1', [fixture.b.policy])).rowCount).toBe(0);
    await a.query('SAVEPOINT wrong_policy');
    await expect(a.query('UPDATE scan_jobs SET scan_policy_id=$1 WHERE id=$2', [fixture.b.policy, aJob]))
      .rejects.toMatchObject({ code: '42501' });
    await a.query('ROLLBACK TO SAVEPOINT wrong_policy');
    await a.query('SAVEPOINT other_job');
    await expect(a.query('INSERT INTO scan_jobs(id,tenant_id,workspace_id,source_binding_id,scan_policy_id,status,idempotency_key,requested_at,updated_at) '
      + "VALUES ($1,$2,$3,$4,$5,'ENQUEUED',$6,now(),now())",
    [randomUUID(), fixture.tenant, fixture.workspace, fixture.a.binding, fixture.a.policy, `synthetic-${randomUUID()}`]))
      .rejects.toMatchObject({ code: '42501' });
    await a.query('ROLLBACK TO SAVEPOINT other_job');
    pending = revoker.query('DELETE FROM source_scan_admissions WHERE id=$1', [aAdmission])
      .then((result) => result.rowCount === 1 ? 'deleted' as const : 'failed' as const, () => 'failed' as const);
    await waitForLock(admin, revokePid);
    await begin(b); bOpen = true;
    const independent = b.query('UPDATE scan_jobs SET failure_reason=$1 WHERE id=$2 RETURNING id', ['synthetic', bJob]);
    const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Independent job write stalled')), 4_000); });
    expect((await Promise.race([independent, deadline])).rows).toEqual([{ id: bJob }]);
    await b.query('COMMIT'); bOpen = false;
    await a.query('COMMIT'); aOpen = false;
    expect(await pending).toBe('deleted'); pending = undefined;
    await begin(a); aOpen = true;
    expect((await a.query('SELECT id FROM scan_jobs WHERE id=$1', [aJob])).rows).toEqual([]);
    expect((await a.query('UPDATE scan_jobs SET failure_reason=$1 WHERE id=$2', ['late', aJob])).rowCount).toBe(0);
    expect((await a.query('SELECT id FROM scan_policies WHERE id=$1', [fixture.a.policy])).rows).toEqual([]);
    await a.query('ROLLBACK'); aOpen = false;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (aOpen) await a.query('ROLLBACK');
    if (bOpen) await b.query('ROLLBACK');
    if (pending !== undefined) await pending;
    if (aConnected) await a.end();
    if (bConnected) await b.end();
    if (revokerConnected) await revoker.end();
    await admin.query('DELETE FROM source_scan_admissions WHERE id IN ($1,$2)', [aAdmission, bAdmission]);
    await admin.query('DELETE FROM scan_jobs WHERE id IN ($1,$2)', [aJob, bJob]);
  }
}

async function waitForLock(admin: Client, pid: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    await admin.query('SELECT pg_stat_clear_snapshot()');
    const result = await admin.query<{ waiting: boolean }>(
      "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND state='active' AND wait_event_type='Lock') AS waiting", [pid]);
    if (result.rows[0]?.waiting === true) return;
    await admin.query('SELECT pg_sleep(0.02)');
  }
  throw new Error('Synthetic job revocation did not reach its admission lock');
}
