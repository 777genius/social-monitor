import { randomUUID } from 'node:crypto';
import { Client } from 'pg';

type Scope = { tenant: string; workspace: string; binding: string; policy: string; interest: string; job: string;
  projector: string; otherProjector: string; scanner: string };
const functionSignature = 'public.source_projection_recover_context(uuid,uuid,uuid,uuid,text)';
const readSql = 'SELECT * FROM public.source_projection_recover_context($1,$2,$3,$4,$5)';

/** Call only after the enclosing test validates the disposable PostgreSQL cluster. */
export const seedAndCheckProjectionContext = async (admin: Client, databaseUrl: string, scope: Scope): Promise<void> => {
  await admin.query('INSERT INTO scan_jobs(id,tenant_id,workspace_id,source_binding_id,scan_policy_id,status,idempotency_key,requested_at,updated_at) '
    + "VALUES ($1,$2,$3,$4,$5,'ENQUEUED',$6,now(),now())",
  [scope.job, scope.tenant, scope.workspace, scope.binding, scope.policy, `synthetic-${scope.job}`]);
  const payload = { tenantId: scope.tenant, workspaceId: scope.workspace, scanJobId: scope.job,
    interestId: scope.interest, sourceBindingId: scope.binding, scanPolicyId: scope.policy, providerKey: 'fake-source',
    sourceQuery: { mode: 'search', query: '  synthetic query  ', parameters: { accessToken: 'fixture-secret-value' } } };
  await admin.query('INSERT INTO outbox_events(id,tenant_id,workspace_id,message_kind,event_type,schema_version,payload,status,correlation_id,created_at,published_at) '
    + "VALUES ($1,$2,$3,'COMMAND','ingestion.scan.execute',1,$4,'PUBLISHED','synthetic',now(),now())",
  [scope.job, scope.tenant, scope.workspace, payload]);
  for (const role of [scope.projector, scope.otherProjector]) {
    const url = new URL(databaseUrl);
    url.username = role;
    const client = new Client({ connectionString: url.toString() });
    await client.connect();
    try {
      if (role === scope.projector) {
        await expect(client.query(readSql, [scope.tenant, scope.workspace, scope.binding, scope.job, 'fake-source']))
          .rejects.toMatchObject({ code: '42501' });
      }
      await client.query('BEGIN');
      await client.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true)",
        [scope.tenant, scope.workspace]);
      const params = [scope.tenant, scope.workspace, scope.binding, scope.job, 'fake-source'];
      if (role === scope.projector) {
        const result = await client.query(readSql, params);
        expect(result.rows).toEqual([{ interest_id: scope.interest, query_mode: 'search', source_query: '  synthetic query  ',
          interest_query_snapshot: null }]);
        expect(JSON.stringify(result.rows)).not.toContain('fixture-secret-value');
        expect((await client.query(readSql, [scope.tenant, scope.workspace, scope.binding, randomUUID(), 'fake-source'])).rows).toEqual([]);
        await client.query('SAVEPOINT raw_outbox');
        await expect(client.query('SELECT payload FROM outbox_events WHERE id=$1', [scope.job])).rejects.toMatchObject({ code: '42501' });
        await client.query('ROLLBACK TO SAVEPOINT raw_outbox');
      } else {
        await expect(client.query(readSql, params)).rejects.toMatchObject({ code: '42501' });
      }
      await client.query('ROLLBACK');
    } finally { await client.end(); }
  }
  const projectorUrl = new URL(databaseUrl);
  projectorUrl.username = scope.projector;
  const projector = new Client({ connectionString: projectorUrl.toString() });
  await projector.connect();
  try {
    const read = async () => {
      await projector.query('BEGIN');
      try {
        await projector.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true)",
          [scope.tenant, scope.workspace]);
        return (await projector.query(readSql, [scope.tenant, scope.workspace, scope.binding, scope.job, 'fake-source'])).rows;
      } finally { await projector.query('ROLLBACK'); }
    };
    try {
      await admin.query("UPDATE outbox_events SET status='PENDING' WHERE id=$1", [scope.job]);
      expect(await read()).toEqual([]);
      await admin.query("UPDATE outbox_events SET status='PUBLISHED',payload=jsonb_set(payload,'{providerKey}',to_jsonb('other'::text)) WHERE id=$1", [scope.job]);
      expect(await read()).toEqual([]);
      await admin.query('UPDATE outbox_events SET payload=$2,schema_version=2 WHERE id=$1', [scope.job, payload]);
      expect(await read()).toEqual([]);
      await admin.query("UPDATE outbox_events SET schema_version=1,payload=jsonb_set(payload,'{sourceQuery,mode}',to_jsonb('unknown'::text)) WHERE id=$1", [scope.job]);
      expect(await read()).toEqual([]);
      await admin.query('UPDATE outbox_events SET payload=$2 WHERE id=$1', [scope.job, payload]);
      await admin.query("UPDATE outbox_events SET schema_version=1,payload=jsonb_set(payload,'{interestId}',to_jsonb($2::text)) WHERE id=$1",
        [scope.job, randomUUID()]);
      expect(await read()).toEqual([]);
      await admin.query('UPDATE outbox_events SET payload=$2 WHERE id=$1', [scope.job, { ...payload, interestQuerySnapshot: '  interest snapshot  ' }]);
      expect(await read()).toMatchObject([{ interest_query_snapshot: '  interest snapshot  ' }]);
      await admin.query('UPDATE outbox_events SET payload=$2 WHERE id=$1', [scope.job, payload]);
      await admin.query('UPDATE scan_jobs SET scan_policy_id=$2 WHERE id=$1', [scope.job, randomUUID()]);
      expect(await read()).toEqual([]);
    } finally {
      await admin.query("UPDATE outbox_events SET status='PUBLISHED',schema_version=1,payload=$2 WHERE id=$1", [scope.job, payload]);
      await admin.query('UPDATE scan_jobs SET scan_policy_id=$2 WHERE id=$1', [scope.job, scope.policy]);
    }
    const writer = new Client({ connectionString: databaseUrl });
    await writer.connect();
    try {
      await projector.query('BEGIN');
      await projector.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true)",
        [scope.tenant, scope.workspace]);
      expect((await projector.query(readSql, [scope.tenant, scope.workspace, scope.binding, scope.job, 'fake-source'])).rows).toHaveLength(1);
      await writer.query('BEGIN');
      await writer.query("SET LOCAL statement_timeout='5s'");
      const pid = (await writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
      const pending = writer.query('UPDATE outbox_events SET status=status WHERE id=$1', [scope.job]);
      let waiting = false;
      for (let attempt = 0; attempt < 40 && !waiting; attempt += 1) {
        const state = await admin.query<{ wait: string | null }>('SELECT wait_event_type AS wait FROM pg_stat_activity WHERE pid=$1', [pid]);
        waiting = state.rows[0]?.wait === 'Lock';
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(waiting).toBe(true);
      await projector.query('ROLLBACK');
      expect((await pending).rowCount).toBe(1);
      await writer.query('ROLLBACK');
    } finally {
      await projector.query('ROLLBACK').catch(() => {});
      await writer.query('ROLLBACK').catch(() => {});
      await writer.end();
    }
  } finally { await projector.end(); }
  // Granting execution to a scanner still cannot give it projection authority.
  await admin.query(`GRANT EXECUTE ON FUNCTION ${functionSignature} TO ${scope.scanner}`);
  const scannerUrl = new URL(databaseUrl);
  scannerUrl.username = scope.scanner;
  const scanner = new Client({ connectionString: scannerUrl.toString() });
  await scanner.connect();
  try {
    await scanner.query('BEGIN');
    await scanner.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true)",
      [scope.tenant, scope.workspace]);
    await expect(scanner.query(readSql, [scope.tenant, scope.workspace, scope.binding, scope.job, 'fake-source']))
      .rejects.toMatchObject({ code: '42501' });
    await scanner.query('ROLLBACK');
  } finally {
    await scanner.end();
    await admin.query(`REVOKE EXECUTE ON FUNCTION ${functionSignature} FROM ${scope.scanner}`);
  }
};
