"""Disposable database checks for the uninstalled materialization experiment."""
import psycopg2

TENANT = '10000000-0000-4000-8000-000000000001'
WORKSPACE = '10000000-0000-4000-8000-000000000002'
A = '10000000-0000-4000-8000-000000000003'
B = '10000000-0000-4000-8000-000000000004'


def check_materialization(test, admin, a, b, root_sql):
    with admin.cursor() as cur:
        cur.execute((root_sql / 'postgres-materializer-prototype.sql').read_text())
    one, two = (test.connect('source_fence_materializer') for _ in range(2))
    two.autocommit = True
    stage_sql = 'SELECT source_fence_test.stage_observation(%s,%s,%s,%s,%s,%s,%s,%s)'
    materialize_sql = 'SELECT * FROM source_fence_test.materialize_one(%s,%s,%s,%s,%s)'

    def stage(db, binding, key, title, at='2026-12-02T00:00:00Z'):
        with db.cursor() as cur:
            cur.execute(stage_sql, (TENANT, WORKSPACE, binding, 'synthetic-provider', key,
                                    title, 'synthetic body', at))

    def materialize(db, binding, key):
        with db.cursor() as cur:
            cur.execute(materialize_sql, (TENANT, WORKSPACE, binding, 'synthetic-provider', key))
            status, feed_id = cur.fetchone()
            return status, str(feed_id) if feed_id is not None else None

    try:
        # Both sources stage the same identity. A's uncommitted projection
        # conflicts, but B gets a bounded deferral and can publish another item.
        stage(a, A, 'projection-race', 'A race')
        stage(b, B, 'projection-race', 'B race')
        stage(b, B, 'projection-independent', 'B independent')
        with one.cursor() as cur:
            cur.execute("SET lock_timeout='2s'")
        pending_a = materialize(one, A, 'projection-race')
        test.assertEqual(pending_a[0], 'projected_in_transaction')
        with one.cursor() as cur:
            cur.execute('SHOW lock_timeout')
            test.assertEqual(cur.fetchone(), ('2s',))
        test.assertEqual(materialize(two, A, 'projection-race'), ('unavailable', None))
        test.assertEqual(materialize(two, B, 'projection-race'), ('deferred', None))
        independent = materialize(two, B, 'projection-independent')
        test.assertEqual(independent[0], 'projected_in_transaction')
        with admin.cursor() as cur:
            cur.execute('SELECT materialized_revision FROM source_fence_test.staged_observations '
                        'WHERE source_binding_id=%s AND provider_item_id=%s', (B, 'projection-race'))
            test.assertEqual(cur.fetchone(), (0,))
        # A crash before commit rolls back both the feed and its completion.
        one.rollback()
        with admin.cursor() as cur:
            cur.execute('SELECT count(*) FROM public.source_items WHERE provider_item_id=%s', ('projection-race',))
            test.assertEqual(cur.fetchone(), (0,))
        published_b = materialize(two, B, 'projection-race')
        test.assertEqual(published_b[0], 'projected_in_transaction')
        one.autocommit = True
        published_a = materialize(one, A, 'projection-race')
        test.assertEqual(published_a, published_b)
        test.assertEqual(materialize(two, B, 'projection-race'), published_b)
        with admin.cursor() as cur:
            cur.execute('SELECT count(*) FROM public.feed_items WHERE id=%s', (published_b[1],))
            test.assertEqual(cur.fetchone(), (1,))

        # A projection error after source insertion rolls back the whole
        # statement and leaves its stage pending, while B can still publish.
        with admin.cursor() as cur:
            cur.execute("""CREATE FUNCTION source_fence_test.fail_synthetic_projection()
              RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
                IF NEW.title='trigger-failure' THEN RAISE EXCEPTION 'synthetic projection failure'; END IF;
                RETURN NEW;
              END $$""")
            cur.execute('CREATE TRIGGER source_fence_synthetic_failure BEFORE INSERT ON public.feed_items '
                        'FOR EACH ROW EXECUTE FUNCTION source_fence_test.fail_synthetic_projection()')
        stage(a, A, 'projection-failure', 'trigger-failure')
        with test.assertRaises(psycopg2.errors.RaiseException):
            materialize(one, A, 'projection-failure')
        with admin.cursor() as cur:
            cur.execute('SELECT count(*) FROM public.source_items WHERE provider_item_id=%s', ('projection-failure',))
            test.assertEqual(cur.fetchone(), (0,))
            cur.execute('SELECT materialized_revision FROM source_fence_test.staged_observations '
                        'WHERE source_binding_id=%s AND provider_item_id=%s', (A, 'projection-failure'))
            test.assertEqual(cur.fetchone(), (0,))
        stage(b, B, 'projection-after-failure', 'healthy')
        test.assertEqual(materialize(two, B, 'projection-after-failure')[0], 'projected_in_transaction')
        stage(a, A, 'projection-failure', 'recovered', '2026-12-03T00:00:00Z')
        test.assertEqual(materialize(one, A, 'projection-failure')[0], 'projected_in_transaction')

        # The experiment explicitly refuses to claim a newer revision was
        # projected; content update semantics are intentionally unimplemented.
        stage(b, B, 'projection-race', 'new content', '2026-12-03T00:00:00Z')
        test.assertEqual(materialize(two, B, 'projection-race'), ('unsupported_revision', published_b[1]))
        with b.cursor() as cur:
            with test.assertRaises(psycopg2.errors.InsufficientPrivilege):
                cur.execute(materialize_sql, (TENANT, WORKSPACE, B, 'synthetic-provider', 'projection-race'))
    finally:
        if not one.autocommit:
            one.rollback()
        one.close()
        two.close()
