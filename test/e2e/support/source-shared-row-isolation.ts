import { randomUUID } from 'node:crypto';
import { Client } from 'pg';

type Scope = { tenant: string; workspace: string; interest: string; a: string; b: string };

/** Only the caller's explicitly verified disposable database may be used. */
export async function checkSharedRowIsolation(admin: Client, databaseUrl: string, scope: Scope): Promise<void> {
  const sourceA = randomUUID(), sourceB = randomUUID(), feedA = randomUUID(), feedB = randomUUID();
  const reader = 'source_test_unmapped_reader';
  let readerCreated = false;
  try {
    for (const [source, feed, binding, suffix] of [[sourceA, feedA, scope.a, 'a'], [sourceB, feedB, scope.b, 'b']] as const) {
      const url = `https://example.test/scope-${suffix}`;
      await admin.query('INSERT INTO source_items(id,tenant_id,workspace_id,source_binding_id,provider_key,provider_item_id,canonical_url,title,body,published_at,content_hash,observed_at,metadata) '
        + "VALUES($1,$2,$3,$4,'fake-source',$5,$6,'Fixture','Fixture',now(),'fixture',now(),'{}')",
      [source, scope.tenant, scope.workspace, binding, `scope-${suffix}`, url]);
      await admin.query('INSERT INTO feed_items(id,tenant_id,workspace_id,interest_id,source_item_id,source_binding_id,provider_key,dedupe_key,canonical_url,title,body_preview,published_at,observed_at,updated_at) '
        + "VALUES($1,$2,$3,$4,$5,$6,'fake-source',$7,$7,'Fixture','Fixture',now(),now(),now())",
      [feed, scope.tenant, scope.workspace, scope.interest, source, binding, url]);
    }
    await admin.query(`CREATE ROLE ${reader} LOGIN NOINHERIT NOBYPASSRLS`);
    readerCreated = true;
    await admin.query(`GRANT USAGE ON SCHEMA public TO ${reader}`);
    await admin.query(`GRANT SELECT ON source_items,feed_items TO ${reader}`);
    for (const [role, own, other, ownFeed, otherFeed] of [
      ['source_worker_fixture_a', sourceA, sourceB, feedA, feedB],
      ['source_projector_fixture_b', sourceB, sourceA, feedB, feedA],
    ] as const) {
      const url = new URL(databaseUrl); url.username = role;
      const peer = new Client({ connectionString: url.toString() });
      await peer.connect();
      try {
        await peer.query('BEGIN');
        await peer.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true)", [scope.tenant, scope.workspace]);
        expect((await peer.query('SELECT id FROM source_items WHERE id=ANY($1::uuid[])', [[own, other]])).rows).toEqual([{ id: own }]);
        expect((await peer.query('SELECT id FROM feed_items WHERE id=ANY($1::uuid[])', [[ownFeed, otherFeed]])).rows).toEqual([{ id: ownFeed }]);
        expect((await peer.query("UPDATE source_items SET title='Changed' WHERE id=$1", [other])).rowCount).toBe(0);
        expect((await peer.query("UPDATE feed_items SET title='Changed' WHERE id=$1", [otherFeed])).rowCount).toBe(0);
        await peer.query('SAVEPOINT forbidden_binding');
        await expect(peer.query('UPDATE source_items SET source_binding_id=$2 WHERE id=$1', [own, own === sourceA ? scope.b : scope.a]))
          .rejects.toMatchObject({ code: '42501' });
        await peer.query('ROLLBACK TO SAVEPOINT forbidden_binding');
        await peer.query('ROLLBACK');
      } finally { await peer.end(); }
    }
    const readerUrl = new URL(databaseUrl); readerUrl.username = reader;
    const checkReader = async (expected: number) => {
      const peer = new Client({ connectionString: readerUrl.toString() });
      await peer.connect();
      try {
        await peer.query('BEGIN');
        await peer.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true)", [scope.tenant, scope.workspace]);
        expect((await peer.query('SELECT count(*)::int AS n FROM source_items WHERE id=ANY($1::uuid[])', [[sourceA, sourceB]])).rows)
          .toEqual([{ n: expected }]);
        await peer.query('ROLLBACK');
      } finally { await peer.end(); }
    };
    await checkReader(2);
    await admin.query(`GRANT source_projector_fixture_a TO ${reader}`);
    await checkReader(0);
    await admin.query(`REVOKE source_projector_fixture_a FROM ${reader}`);
    await checkReader(2);
  } finally {
    if (readerCreated) await admin.query(`DROP OWNED BY ${reader}; DROP ROLE ${reader}`);
    await admin.query('DELETE FROM feed_items WHERE id=ANY($1::uuid[])', [[feedA, feedB]]);
    await admin.query('DELETE FROM source_items WHERE id=ANY($1::uuid[])', [[sourceA, sourceB]]);
  }
}
