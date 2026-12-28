import { Client } from 'pg';

/** Called only by the private disposable-cluster E2E after identity checks. */
export const checkCandidateRetentionIsolation = async (
  admin: Client, databaseUrl: string, ids: { locked: string; expired: string; future: string; refreshed: string },
): Promise<void> => {
  await admin.query('CREATE ROLE source_worker_fixture_maintenance LOGIN NOINHERIT NOBYPASSRLS');
  await admin.query('GRANT USAGE ON SCHEMA public TO source_worker_fixture_maintenance');
  await admin.query('GRANT EXECUTE ON FUNCTION public.purge_expired_source_candidate_memory(timestamptz,integer) '
    + 'TO source_worker_fixture_maintenance');
  const url = new URL(databaseUrl);
  url.username = 'source_worker_fixture_maintenance';
  const maintenance = new Client({ connectionString: url.toString() });
  const locker = new Client({ connectionString: databaseUrl });
  await maintenance.connect();
  await locker.connect();
  try {
    await expect(maintenance.query('SELECT id FROM source_candidate_memory LIMIT 1')).rejects.toMatchObject({ code: '42501' });
    await expect(maintenance.query("SELECT public.purge_expired_source_candidate_memory(now()+interval '1 hour',1)"))
      .rejects.toMatchObject({ code: '22023' });
    for (const limit of [0, 501]) {
      await expect(maintenance.query('SELECT public.purge_expired_source_candidate_memory(now(),$1)', [limit]))
        .rejects.toMatchObject({ code: '22023' });
    }
    await locker.query('BEGIN');
    await locker.query('SELECT id FROM source_candidate_memory WHERE id=$1 FOR UPDATE', [ids.locked]);
    await locker.query("UPDATE source_candidate_memory SET expires_at=now()+interval '1 hour' WHERE id=$1", [ids.refreshed]);
    await maintenance.query('SELECT public.purge_expired_source_candidate_memory(now(),500)');
    const afterFirst = await admin.query('SELECT id FROM source_candidate_memory WHERE id=ANY($1::uuid[])',
      [[ids.locked, ids.expired, ids.future, ids.refreshed]]);
    expect(afterFirst.rows).toEqual(expect.arrayContaining([{ id: ids.locked }, { id: ids.future }, { id: ids.refreshed }]));
    expect(afterFirst.rows).not.toEqual(expect.arrayContaining([{ id: ids.expired }]));
    await locker.query('COMMIT');
    await maintenance.query('SELECT public.purge_expired_source_candidate_memory(now(),500)');
    const afterSecond = await admin.query('SELECT id FROM source_candidate_memory WHERE id=ANY($1::uuid[])',
      [[ids.locked, ids.expired, ids.future, ids.refreshed]]);
    expect(afterSecond.rows).toHaveLength(2);
    expect(afterSecond.rows).toEqual(expect.arrayContaining([{ id: ids.future }, { id: ids.refreshed }]));
  } finally {
    await locker.query('ROLLBACK');
    await locker.end();
    await maintenance.end();
  }
};
