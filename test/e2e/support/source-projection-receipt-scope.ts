import { Client } from 'pg';

type Scope = { tenant: string; workspace: string; job: string; ownRole: string; otherRole: string };

/** The caller has already verified the private synthetic test cluster. */
export const checkProjectionReceiptScope = async (databaseUrl: string, scope: Scope): Promise<void> => {
  for (const [role, expected] of [[scope.ownRole, 2], [scope.otherRole, 0]] as const) {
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
      expect((await client.query('DELETE FROM source_observation_projections WHERE scan_job_id=$1', [scope.job])).rowCount).toBe(0);
      expect((await client.query('UPDATE source_observation_projections SET context_digest=$2 WHERE scan_job_id=$1',
        [scope.job, '0'.repeat(64)])).rowCount).toBe(0);
      await client.query('ROLLBACK');
    } finally { await client.end(); }
  }
};
