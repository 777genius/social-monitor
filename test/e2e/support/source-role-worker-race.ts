import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';

type Source = { binding: string; policy: string; role: 'source_worker_fixture_a' | 'source_worker_fixture_b' };
type Fixture = { tenant: string; workspace: string; interest: string; a: Source; b: Source };
type Message = { kind: 'held' | 'projected-and-held' | 'rejected' | 'succeeded'; leaseHeld?: boolean; fetched?: number; projected?: number };

/** Caller has already established that admin is connected to its private synthetic cluster. */
export const checkScopedWorkerProcesses = async (admin: Client, databaseUrl: string, fixture: Fixture): Promise<void> => {
  for (const source of [fixture.a, fixture.b]) {
    await admin.query(`CREATE ROLE ${source.role} LOGIN NOINHERIT NOBYPASSRLS`);
    await admin.query(`GRANT USAGE ON SCHEMA public TO ${source.role}`);
    // Only admission and lease have source RLS in this test. Other table grants
    // intentionally demonstrate integration, not full source confinement.
    await admin.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO ${source.role}`);
    await admin.query(`REVOKE ALL ON source_scan_role_scopes FROM ${source.role}`);
    await admin.query(`GRANT EXECUTE ON FUNCTION public.source_scan_scope_matches(uuid,uuid,uuid) TO ${source.role}`);
    await admin.query('INSERT INTO source_scan_role_scopes(role_oid,role_name,tenant_id,workspace_id,source_binding_id) '
      + 'SELECT oid::bigint,rolname,$1,$2,$3 FROM pg_roles WHERE rolname=$4',
    [fixture.tenant, fixture.workspace, source.binding, source.role]);
    await admin.query('UPDATE source_scan_role_scopes SET active=true WHERE role_name=$1', [source.role]);
  }
  const children: ChildProcess[] = [];
  const start = (source: Source, mode: 'hold' | 'hold-after-projection' | 'run') => {
    const child = spawn(process.execPath, ['-r', 'ts-node/register', '-r', 'tsconfig-paths/register',
      'test/e2e/support/source-role-worker-child.ts'], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: {
      PATH: process.env.PATH, SOURCE_ISOLATION_TEST_DATABASE_URL: databaseUrl,
      SOURCE_ISOLATION_TEST_PG_ROOT: process.env.SOURCE_ISOLATION_TEST_PG_ROOT,
      SOURCE_ROLE_WORKER_FIXTURE: JSON.stringify({ tenant: fixture.tenant, workspace: fixture.workspace,
        interest: fixture.interest, binding: source.binding, policy: source.policy, role: source.role, mode, job: randomUUID() }),
      TS_NODE_TRANSPILE_ONLY: 'true', TS_NODE_COMPILER_OPTIONS: '{"rootDir":"."}', NODE_ENV: 'test',
    } });
    children.push(child);
    const messages: Message[] = [];
    const waiting: Array<(message: Message) => void> = [];
    child.on('message', (message: Message) => {
      const resolve = waiting.shift();
      if (resolve) resolve(message); else messages.push(message);
    });
    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    const receive = async (): Promise<Message> => {
      const existing = messages.shift();
      if (existing) return existing;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          new Promise<Message>((resolve) => waiting.push(resolve)),
          exited.then(() => { throw new Error('Synthetic worker exited before reporting'); }),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Synthetic worker timed out')), 15_000); }),
        ]);
      } finally { if (timer) clearTimeout(timer); }
    };
    return { child, receive, exited };
  };
  try {
    const a = start(fixture.a, 'hold');
    expect(await a.receive()).toEqual({ kind: 'held' });
    const overlap = start(fixture.a, 'run');
    expect(await overlap.receive()).toEqual({ kind: 'rejected', leaseHeld: true });
    expect(await overlap.exited).toBe(0);
    const b = start(fixture.b, 'run');
    expect(await b.receive()).toEqual({ kind: 'succeeded', fetched: 1, projected: 1 });
    expect(await b.exited).toBe(0);
    const cursors = await admin.query('SELECT source_binding_id FROM cursor_checkpoints '
      + 'WHERE tenant_id=$1 AND source_binding_id IN ($2,$3)', [fixture.tenant, fixture.a.binding, fixture.b.binding]);
    expect(cursors.rows).toEqual([{ source_binding_id: fixture.b.binding }]);
    a.child.send('resume');
    expect(await a.receive()).toEqual({ kind: 'succeeded', fetched: 1, projected: 1 });
    expect(await a.exited).toBe(0);
    const final = await admin.query('SELECT source_binding_id FROM cursor_checkpoints '
      + 'WHERE tenant_id=$1 AND source_binding_id IN ($2,$3)', [fixture.tenant, fixture.a.binding, fixture.b.binding]);
    expect(final.rows).toEqual(expect.arrayContaining([{ source_binding_id: fixture.a.binding }, { source_binding_id: fixture.b.binding }]));

    // Kill A after real source and feed writes commit but before its cursor is
    // advanced. Preserve its admission; it is not safe to infer no effects.
    const beforeCrash = await admin.query('SELECT '
      + '(SELECT count(*)::int FROM feed_items WHERE tenant_id=$1 AND source_binding_id=$2) AS projected, '
      + '(SELECT updated_at FROM cursor_checkpoints WHERE tenant_id=$1 AND source_binding_id=$2) AS checkpoint',
    [fixture.tenant, fixture.a.binding]);
    const dying = start(fixture.a, 'hold-after-projection');
    expect(await dying.receive()).toEqual({ kind: 'projected-and-held' });
    const afterProjection = await admin.query('SELECT '
      + '(SELECT count(*)::int FROM feed_items WHERE tenant_id=$1 AND source_binding_id=$2) AS projected, '
      + '(SELECT updated_at FROM cursor_checkpoints WHERE tenant_id=$1 AND source_binding_id=$2) AS checkpoint',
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
      + 'WHERE tenant_id=$1 AND source_binding_id=$2', [fixture.tenant, fixture.a.binding]);
    expect(retainedAfterB.rows).toEqual([{ source_binding_id: fixture.a.binding }]);
    const cursorAfterB = await admin.query('SELECT updated_at FROM cursor_checkpoints '
      + 'WHERE tenant_id=$1 AND source_binding_id=$2', [fixture.tenant, fixture.a.binding]);
    expect(cursorAfterB.rows[0]!.updated_at).toEqual(beforeCrash.rows[0]!.checkpoint);
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await Promise.all(children.map((child) => child.exitCode === null && child.signalCode === null
      ? new Promise<void>((resolve) => child.once('exit', () => resolve())) : Promise.resolve()));
  }
};
