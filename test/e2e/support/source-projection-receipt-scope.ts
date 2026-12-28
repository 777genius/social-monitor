import { randomUUID } from 'node:crypto';
import { Client } from 'pg';

type Scope = { tenant: string; workspace: string; binding: string; job: string; ownRole: string; otherRole: string; scanRole: string };

/** The caller has already verified the private synthetic test cluster. */
export const checkProjectionReceiptScope = async (admin: Client, databaseUrl: string, scope: Scope): Promise<void> => {
  const original = (await admin.query<{ external_id: string; source_item_id: string; feed_item_id: string; context_digest: string }>(
    'SELECT external_id,source_item_id,feed_item_id,context_digest FROM source_observation_projections WHERE scan_job_id=$1 LIMIT 1', [scope.job])).rows[0]!;
  for (const [role, expected] of [[scope.ownRole, 2], [scope.otherRole, 0], [scope.scanRole, 0]] as const) {
    const url = new URL(databaseUrl);
    url.username = role;
    const client = new Client({ connectionString: url.toString() });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true)",
        [scope.tenant, scope.workspace]);
      expect((await client.query('SELECT count(*)::int AS count FROM source_observation_projections WHERE scan_job_id=$1',
        [scope.job])).rows).toEqual([{ count: expected }]);
      if (role === scope.scanRole) {
        await client.query('SAVEPOINT forged_receipt');
        await expect(client.query('INSERT INTO source_observation_projections(id,tenant_id,workspace_id,source_binding_id,scan_job_id,provider_key,external_id,source_item_id,feed_item_id,context_digest) '
          + "VALUES ($1,$2,$3,$4,$5,'fake-source',$6,$7,$8,$9)",
        [randomUUID(), scope.tenant, scope.workspace, scope.binding, scope.job, original.external_id,
          original.source_item_id, original.feed_item_id, original.context_digest])).rejects.toMatchObject({ code: '42501' });
        await client.query('ROLLBACK TO SAVEPOINT forged_receipt');
        expect((await client.query('DELETE FROM source_observation_projections WHERE scan_job_id=$1', [scope.job])).rowCount).toBe(0);
        expect((await client.query('UPDATE source_observation_projections SET context_digest=$2 WHERE scan_job_id=$1',
          [scope.job, '0'.repeat(64)])).rowCount).toBe(0);
      } else {
        await client.query('SAVEPOINT no_mutation');
        await expect(client.query('DELETE FROM source_observation_projections WHERE scan_job_id=$1', [scope.job]))
          .rejects.toMatchObject({ code: '42501' });
        await client.query('ROLLBACK TO SAVEPOINT no_mutation');
      }
      await client.query('ROLLBACK');
    } finally { await client.end(); }
  }
};

/** Even an accidentally granted table privilege cannot turn a projector into a scanner. */
export const checkProjectorCannotAdmitScan = async (admin: Client, databaseUrl: string, scope: Scope): Promise<void> => {
  await admin.query(`GRANT SELECT,INSERT ON source_scan_admissions TO ${scope.ownRole}`);
  await admin.query(`GRANT EXECUTE ON FUNCTION public.source_scan_scope_matches(uuid,uuid,uuid,text) TO ${scope.ownRole}`);
  const url = new URL(databaseUrl);
  url.username = scope.ownRole;
  const client = new Client({ connectionString: url.toString() });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true)",
      [scope.tenant, scope.workspace]);
    await expect(client.query('INSERT INTO source_scan_admissions(id,tenant_id,workspace_id,source_binding_id,scan_job_id,provider_key,acquired_at) '
      + "VALUES ($1,$2,$3,$4,$5,'fake-source',now())", [randomUUID(), scope.tenant, scope.workspace, scope.binding, randomUUID()]))
      .rejects.toMatchObject({ code: '42501' });
    await client.query('ROLLBACK');
  } finally {
    await client.end();
    await admin.query(`REVOKE ALL ON source_scan_admissions FROM ${scope.ownRole}`);
    await admin.query(`REVOKE EXECUTE ON FUNCTION public.source_scan_scope_matches(uuid,uuid,uuid,text) FROM ${scope.ownRole}`);
  }
};
