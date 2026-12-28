"""Probe actual Prisma feed uniqueness in the disposable full-schema database."""
import psycopg2

TENANT = '91000000-0000-4000-8000-000000000001'
WORKSPACE = '91000000-0000-4000-8000-000000000002'
INTEREST = '91000000-0000-4000-8000-000000000003'
A = '91000000-0000-4000-8000-000000000004'
B = '91000000-0000-4000-8000-000000000005'
ITEM_A = '91000000-0000-4000-8000-000000000006'
ITEM_B = '91000000-0000-4000-8000-000000000007'
ITEM_C = '91000000-0000-4000-8000-000000000008'
FEED_A = '91000000-0000-4000-8000-000000000009'
FEED_B = '91000000-0000-4000-8000-000000000010'
FEED_C = '91000000-0000-4000-8000-000000000011'


def check_feed_dedupe_contention(case, database='test_source_fence'):
    admin = a = b = None
    source_ids = []
    feed_ids = []
    item_sql = '''INSERT INTO source_items(id,tenant_id,workspace_id,source_binding_id,provider_key,
      provider_item_id,canonical_url,title,body,published_at,content_hash,observed_at,metadata)
      VALUES (%s,%s,%s,%s,%s,%s,%s,'synthetic','synthetic',now(),'synthetic',now(),'{}')'''
    feed_sql = '''INSERT INTO feed_items(id,tenant_id,workspace_id,interest_id,source_item_id,source_binding_id,
      provider_key,dedupe_key,canonical_url,title,body_preview,published_at,observed_at,updated_at)
      VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,'synthetic','synthetic',now(),now(),now())
      ON CONFLICT (tenant_id,interest_id,dedupe_key) DO UPDATE SET title=EXCLUDED.title RETURNING id'''
    shared, distinct = 'https://example.test/shared', 'https://example.test/independent'
    try:
        admin = case.connect(case.user, database)
        admin.autocommit = True
        a = case.connect(case.user, database)
        b = case.connect(case.user, database)
        with admin.cursor() as cur:
            cur.execute('SELECT EXISTS(SELECT 1 FROM source_items WHERE id IN (%s,%s,%s)) '
                        'OR EXISTS(SELECT 1 FROM feed_items WHERE id IN (%s,%s,%s))',
                        (ITEM_A, ITEM_B, ITEM_C, FEED_A, FEED_B, FEED_C))
            if cur.fetchone()[0]: raise RuntimeError('synthetic feed identifiers already exist')
            for item, binding, provider, url in ((ITEM_A, A, 'reddit', shared),
                                                   (ITEM_B, B, 'hacker-news', shared),
                                                   (ITEM_C, B, 'hacker-news', distinct)):
                cur.execute(item_sql, (item, TENANT, WORKSPACE, binding, provider, item, url))
                source_ids.append(item)
        with a.cursor() as cur:
            cur.execute(feed_sql, (FEED_A, TENANT, WORKSPACE, INTEREST, ITEM_A, A, 'reddit', shared, shared))
            case.assertEqual(str(cur.fetchone()[0]), FEED_A)
        with b.cursor() as cur:
            cur.execute("SET LOCAL lock_timeout='250ms'")
            with case.assertRaises(psycopg2.errors.LockNotAvailable):
                cur.execute(feed_sql, (FEED_B, TENANT, WORKSPACE, INTEREST, ITEM_B, B, 'hacker-news', shared, shared))
        b.rollback()
        with b.cursor() as cur:
            cur.execute("SET LOCAL lock_timeout='2s'")
            cur.execute(feed_sql, (FEED_C, TENANT, WORKSPACE, INTEREST, ITEM_C, B, 'hacker-news', distinct, distinct))
            case.assertEqual(str(cur.fetchone()[0]), FEED_C)
        try: b.commit()
        except BaseException:
            type(case).custody.unproven = True
            raise
        feed_ids.append(FEED_C)
        a.rollback()
        with b.cursor() as cur:
            cur.execute(feed_sql, (FEED_B, TENANT, WORKSPACE, INTEREST, ITEM_B, B, 'hacker-news', shared, shared))
            case.assertEqual(str(cur.fetchone()[0]), FEED_B)
        try: b.commit()
        except BaseException:
            type(case).custody.unproven = True
            raise
        feed_ids.append(FEED_B)
        with admin.cursor() as cur:
            cur.execute('DELETE FROM feed_items WHERE id=%s', (FEED_B,))
        feed_ids.remove(FEED_B)
        with a.cursor() as cur:
            cur.execute(feed_sql, (FEED_A, TENANT, WORKSPACE, INTEREST, ITEM_A, A, 'reddit', shared, shared))
            case.assertEqual(str(cur.fetchone()[0]), FEED_A)
        try: a.commit()
        except BaseException:
            type(case).custody.unproven = True
            raise
        feed_ids.append(FEED_A)
        with b.cursor() as cur:
            cur.execute(feed_sql, (FEED_B, TENANT, WORKSPACE, INTEREST, ITEM_B, B, 'hacker-news', shared, shared))
            case.assertEqual(str(cur.fetchone()[0]), FEED_A)
        try: b.commit()
        except BaseException:
            type(case).custody.unproven = True
            raise
    finally:
        errors = []
        for connection in (a, b):
            if connection is not None:
                try: connection.rollback()
                except BaseException as error: errors.append(error)
        if admin is not None and not errors and not type(case).custody.unproven:
            try:
                with admin.cursor() as cur:
                    cur.execute('DELETE FROM feed_items WHERE id=ANY(%s::uuid[])', (feed_ids,))
                    cur.execute('DELETE FROM source_items WHERE id=ANY(%s::uuid[])', (source_ids,))
            except BaseException as error: errors.append(error)
        for connection in (a, b, admin):
            if connection is not None:
                try: connection.close()
                except BaseException as error: errors.append(error)
        if errors:
            type(case).custody.unproven = True
            raise RuntimeError('synthetic feed contention cleanup unproven') from errors[0]
