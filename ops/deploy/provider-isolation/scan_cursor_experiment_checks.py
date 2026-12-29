"""Full-scan cursor experiment against a private, disposable PostgreSQL schema."""
import json
import psycopg2

TENANT = '10000000-0000-4000-8000-000000000001'
WORKSPACE = '10000000-0000-4000-8000-000000000002'
A = '10000000-0000-4000-8000-000000000003'
B = '10000000-0000-4000-8000-000000000004'
ATTEMPT_A = '50000000-0000-4000-8000-000000000001'
ATTEMPT_B = '50000000-0000-4000-8000-000000000002'
STALE_A = '50000000-0000-4000-8000-000000000003'
NEXT_B = '50000000-0000-4000-8000-000000000004'


def check_scan_cursor(test, admin, a, b, root_sql):
    with admin.cursor() as cur:
        cur.execute((root_sql / 'postgres-scan-cursor-prototype.sql').read_text())
    materializer = test.connect('source_fence_materializer')
    materializer.autocommit = True

    def call(db, sql, args):
        with db.cursor() as cur:
            cur.execute(sql, args)
            return cur.fetchone()[0]

    def begin(db, attempt, binding, count, base, next_cursor):
        return call(db, 'SELECT source_fence_test.capture_begin(%s,%s,%s,%s,%s,%s,%s::jsonb,%s::jsonb)',
                    (attempt, TENANT, WORKSPACE, binding, 'synthetic-provider', count,
                     None if base is None else json.dumps({'cursor': base}), json.dumps({'cursor': next_cursor})))

    def append(db, attempt, ordinal, external, title, observed='2026-12-02T00:00:00Z'):
        return call(db, 'SELECT source_fence_test.capture_item(%s,%s,%s,%s,%s,%s)',
                    (attempt, ordinal, external, title, 'synthetic body', observed))

    def seal(db, attempt):
        return call(db, 'SELECT source_fence_test.capture_seal(%s)', (attempt,))

    def project(attempt, ordinal):
        return call(materializer, 'SELECT source_fence_test.project_batch_item(%s,%s)', (attempt, ordinal))

    def finish(attempt):
        return call(materializer, 'SELECT source_fence_test.finish_batch(%s)', (attempt,))

    def cursor(binding):
        with admin.cursor() as cur:
            cur.execute('SELECT cursor_payload FROM source_fence_test.scan_cursor_checkpoints '
                        "WHERE tenant_id=%s AND workspace_id=%s AND source_binding_id=%s AND provider_key='synthetic-provider'",
                        (TENANT, WORKSPACE, binding))
            row = cur.fetchone()
            return None if row is None else row[0]

    try:
        with test.assertRaises(psycopg2.errors.InvalidParameterValue):
            begin(a, '50000000-0000-4000-8000-000000000005', A, 0, None, 'unproven-empty')
        begin(a, ATTEMPT_A, A, 2, None, 'cursor-a-1')
        append(a, ATTEMPT_A, 0, 'batch-a-0', 'A first')
        append(a, ATTEMPT_A, 0, 'batch-a-0', 'A first')
        with test.assertRaises(psycopg2.errors.CheckViolation):
            append(a, ATTEMPT_A, 0, 'batch-a-0', 'changed replay')
        with test.assertRaises(psycopg2.errors.CheckViolation):
            seal(a, ATTEMPT_A)
        with test.assertRaises(psycopg2.errors.InsufficientPrivilege):
            seal(b, ATTEMPT_A)
        append(a, ATTEMPT_A, 1, 'batch-a-1', 'trigger-failure')
        seal(a, ATTEMPT_A)
        with test.assertRaises(psycopg2.errors.InvalidParameterValue):
            append(a, ATTEMPT_A, 1, 'batch-a-1', 'trigger-failure')
        test.assertEqual(project(ATTEMPT_A, 0), 'projected_in_transaction')
        with test.assertRaises(psycopg2.errors.RaiseException):
            project(ATTEMPT_A, 1)
        test.assertEqual(finish(ATTEMPT_A), 'pending')
        test.assertIsNone(cursor(A))
        with admin.cursor() as cur:
            cur.execute('SELECT count(*) FROM public.source_items WHERE provider_item_id=%s', ('batch-a-1',))
            test.assertEqual(cur.fetchone(), (0,))

        # The independent source completes its batch while A is incomplete.
        begin(b, ATTEMPT_B, B, 1, None, 'cursor-b-1')
        append(b, ATTEMPT_B, 0, 'batch-b-0', 'B first')
        seal(b, ATTEMPT_B)
        materializer.autocommit = False
        test.assertEqual(project(ATTEMPT_B, 0), 'projected_in_transaction')
        test.assertEqual(finish(ATTEMPT_B), 'applied_in_transaction')
        # Simulate loss of the worker before commit: neither cursor nor batch
        # completion is durable, even though the function returned a result.
        materializer.rollback()
        test.assertIsNone(cursor(B))
        with admin.cursor() as cur:
            cur.execute('SELECT state FROM source_fence_test.scan_batches WHERE attempt_id=%s', (ATTEMPT_B,))
            test.assertEqual(cur.fetchone(), ('SEALED',))
        materializer.autocommit = True
        test.assertEqual(project(ATTEMPT_B, 0), 'projected_in_transaction')
        test.assertEqual(finish(ATTEMPT_B), 'applied_in_transaction')
        test.assertEqual(cursor(B), {'cursor': 'cursor-b-1'})
        test.assertIsNone(cursor(A))

        # Remove only the synthetic failure trigger, retry A, and confirm the
        # cursor moves after both durable item projections.
        with admin.cursor() as cur:
            cur.execute('DROP TRIGGER source_fence_synthetic_failure ON public.feed_items')
        test.assertEqual(project(ATTEMPT_A, 1), 'projected_in_transaction')
        test.assertEqual(finish(ATTEMPT_A), 'applied_in_transaction')
        test.assertEqual(finish(ATTEMPT_A), 'applied_in_transaction')
        test.assertEqual(cursor(A), {'cursor': 'cursor-a-1'})

        begin(b, NEXT_B, B, 1, 'cursor-b-1', 'cursor-b-2')
        append(b, NEXT_B, 0, 'batch-b-next', 'B next')
        seal(b, NEXT_B)
        test.assertEqual(project(NEXT_B, 0), 'projected_in_transaction')
        test.assertEqual(finish(NEXT_B), 'applied_in_transaction')
        test.assertEqual(cursor(B), {'cursor': 'cursor-b-2'})
        # A newer observation from B of A's existing canonical item updates the
        # read model; a late older observation remains preserved in its batch
        # without rolling the shared item or feed back.
        newer_b = '50000000-0000-4000-8000-000000000008'
        older_b = '50000000-0000-4000-8000-000000000009'
        begin(b, newer_b, B, 2, 'cursor-b-2', 'cursor-b-3')
        append(b, newer_b, 0, 'batch-a-0', 'B newer', '2026-12-02T02:00:00Z')
        append(b, newer_b, 1, 'batch-b-unrelated', 'B unrelated')
        seal(b, newer_b)
        locker = test.connect(admin.info.user)
        try:
            with locker.cursor() as cur:
                cur.execute('SELECT id FROM public.source_items WHERE provider_item_id=%s FOR UPDATE', ('batch-a-0',))
            test.assertEqual(project(newer_b, 0), 'deferred')
            test.assertEqual(project(newer_b, 1), 'projected_in_transaction')
            test.assertEqual(finish(newer_b), 'pending')
            test.assertEqual(cursor(B), {'cursor': 'cursor-b-2'})
            independent_a = '50000000-0000-4000-8000-000000000010'
            begin(a, independent_a, A, 1, 'cursor-a-1', 'cursor-a-2')
            append(a, independent_a, 0, 'batch-a-independent', 'A independent')
            seal(a, independent_a)
            test.assertEqual(project(independent_a, 0), 'projected_in_transaction')
            test.assertEqual(finish(independent_a), 'applied_in_transaction')
            test.assertEqual(cursor(A), {'cursor': 'cursor-a-2'})
        finally:
            locker.rollback()
            locker.close()
        test.assertEqual(project(newer_b, 0), 'projected_in_transaction')
        test.assertEqual(finish(newer_b), 'applied_in_transaction')
        # Compare-and-set prevents an old batch overwriting a later checkpoint;
        # the affected binding stays pending while B can advance independently.
        begin(a, STALE_A, A, 1, 'cursor-a-2', 'cursor-a-old-result')
        append(a, STALE_A, 0, 'batch-a-stale', 'A stale')
        seal(a, STALE_A)
        test.assertEqual(project(STALE_A, 0), 'projected_in_transaction')
        with admin.cursor() as cur:
            cur.execute('UPDATE source_fence_test.scan_cursor_checkpoints SET cursor_payload=%s::jsonb '
                        "WHERE tenant_id=%s AND source_binding_id=%s AND provider_key='synthetic-provider'",
                        (json.dumps({'cursor': 'cursor-a-newer'}), TENANT, A))
        test.assertEqual(finish(STALE_A), 'stale_cursor')
        test.assertEqual(cursor(A), {'cursor': 'cursor-a-newer'})
        with test.assertRaises(psycopg2.errors.UniqueViolation):
            begin(a, '50000000-0000-4000-8000-000000000006', A, 1, 'cursor-a-newer', 'unsafe-replay')
        begin(b, older_b, B, 1, 'cursor-b-3', 'cursor-b-4')
        append(b, older_b, 0, 'batch-a-0', 'B older', '2026-12-02T01:00:00Z')
        seal(b, older_b)
        test.assertEqual(project(older_b, 0), 'projected_in_transaction')
        test.assertEqual(finish(older_b), 'applied_in_transaction')
        with admin.cursor() as cur:
            cur.execute('SELECT title FROM public.source_items WHERE provider_item_id=%s', ('batch-a-0',))
            test.assertEqual(cur.fetchone(), ('B newer',))
            cur.execute('SELECT title FROM public.feed_items WHERE dedupe_key=%s', ('synthetic-provider:batch-a-0',))
            test.assertEqual(cur.fetchone(), ('B newer',))
            cur.execute('SELECT title FROM source_fence_test.scan_batch_items WHERE attempt_id=%s', (older_b,))
            test.assertEqual(cur.fetchone(), ('B older',))
        test.assertEqual(cursor(B), {'cursor': 'cursor-b-4'})
        conflict_b = '50000000-0000-4000-8000-000000000007'
        begin(b, conflict_b, B, 1, 'cursor-b-4', 'must-not-advance')
        append(b, conflict_b, 0, 'batch-a-0', 'different content', '2026-12-02T02:00:00Z')
        seal(b, conflict_b)
        test.assertEqual(project(conflict_b, 0), 'unsupported_content_revision')
        test.assertEqual(finish(conflict_b), 'pending')
        test.assertEqual(cursor(B), {'cursor': 'cursor-b-4'})
        with b.cursor() as cur:
            with test.assertRaises(psycopg2.errors.InsufficientPrivilege):
                cur.execute('SELECT source_fence_test.finish_batch(%s)', (STALE_A,))
    finally:
        if not materializer.autocommit:
            materializer.rollback()
        materializer.close()
