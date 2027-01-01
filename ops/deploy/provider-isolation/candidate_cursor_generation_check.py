"""Check cursor generations using only the synthetic candidate PostgreSQL cluster."""
import psycopg2


def check_cursor_generations(case, admin, b, database, scope, ids):
    tenant, workspace, binding_a, binding_b, job_a, job_b, admission_b = ids
    old_admission = '20000000-0000-4000-8000-000000000001'
    new_admission = '20000000-0000-4000-8000-000000000002'
    old_cursor = '20000000-0000-4000-8000-000000000003'
    legacy_cursor = '20000000-0000-4000-8000-000000000004'
    b_cursor = '20000000-0000-4000-8000-000000000005'
    function = 'public.source_scan_cursor_generation(uuid,uuid,uuid,text,uuid,uuid)'
    match_function = 'public.source_scan_cursor_generation_matches(uuid,uuid,uuid,text,uuid,uuid,uuid)'
    admission_function = 'public.source_scan_cursor_admission_matches(uuid,uuid,uuid,text)'
    old = new = None
    try:
        with admin.cursor() as cur:
            # The previous job race has revoked A's admission. Retire its role;
            # B remains live throughout the generation transition.
            cur.execute("UPDATE source_scan_role_scopes SET active=false WHERE role_name='source_admission_test_a'")
            for role in ('source_cursor_test_old', 'source_cursor_test_new'):
                cur.execute(f'CREATE ROLE {role} LOGIN NOINHERIT NOBYPASSRLS')
                cur.execute(f'GRANT USAGE ON SCHEMA public TO {role}; '
                            f'GRANT SELECT,INSERT,UPDATE ON cursor_checkpoints TO {role}; '
                            f'GRANT SELECT ON source_scan_admissions TO {role}; '
                            f'GRANT EXECUTE ON FUNCTION {function},{match_function},{admission_function} TO {role}')
                cur.execute(f'GRANT EXECUTE ON FUNCTION public.source_scan_scope_matches(uuid,uuid,uuid,text) TO {role}')
            cur.execute(f'GRANT EXECUTE ON FUNCTION {function},{match_function},{admission_function} TO source_admission_test_b')
            _provision(cur, 'source_cursor_test_old', tenant, workspace, binding_a)
            cur.execute("INSERT INTO source_scan_admissions(id,tenant_id,workspace_id,source_binding_id,provider_key,scan_job_id,acquired_at) VALUES (%s,%s,%s,%s,'fake-source',%s,now())",
                        (old_admission, tenant, workspace, binding_a, job_a))
            cur.execute("INSERT INTO cursor_checkpoints(id,tenant_id,workspace_id,source_binding_id,provider_key,cursor_payload,created_at,updated_at) VALUES (%s,%s,%s,%s,'fake-source',%s::jsonb,now(),now())",
                        (legacy_cursor, tenant, workspace, binding_a, '{"cursor":"legacy"}'))
        old = case.connect('source_cursor_test_old', database)
        new = case.connect('source_cursor_test_new', database)
        scope(old)
        with old.cursor() as cur:
            _insert(cur, old_cursor, tenant, workspace, binding_a, old_admission, job_a, 'old')
            cur.execute('SELECT id::text FROM cursor_checkpoints WHERE source_binding_id=%s', (binding_a,))
            case.assertEqual(cur.fetchall(), [(old_cursor,)])
            cur.execute('SELECT binding_epoch::text,catalog_epoch::text,profile_epoch::text FROM cursor_checkpoints WHERE id=%s', (old_cursor,))
            old_epochs = cur.fetchone()
            case.assertIsNotNone(old_epochs)
        old.commit()
        scope(b)
        with b.cursor() as cur:
            _insert(cur, b_cursor, tenant, workspace, binding_b, admission_b, job_b, 'independent')
            cur.execute('SELECT binding_epoch::text,catalog_epoch::text,profile_epoch::text FROM cursor_checkpoints WHERE id=%s', (b_cursor,))
            b_epochs = cur.fetchone()
            case.assertIsNotNone(b_epochs)
        b.commit()
        with admin.cursor() as cur:
            cur.execute('DELETE FROM source_scan_admissions WHERE id=%s', (old_admission,))
            case.assertEqual(cur.rowcount, 1)
            cur.execute("UPDATE source_scan_role_scopes SET active=false WHERE role_name='source_cursor_test_old'")
            cur.execute("UPDATE source_bindings SET config='{\"generation\":2}'::jsonb WHERE id=%s", (binding_a,))
            case.assertEqual(cur.rowcount, 1)
            _provision(cur, 'source_cursor_test_new', tenant, workspace, binding_a)
            cur.execute("INSERT INTO source_scan_admissions(id,tenant_id,workspace_id,source_binding_id,provider_key,scan_job_id,acquired_at) VALUES (%s,%s,%s,%s,'fake-source',%s,now())",
                        (new_admission, tenant, workspace, binding_a, job_a))
        scope(old)
        with old.cursor() as cur:
            cur.execute('SELECT id FROM cursor_checkpoints WHERE source_binding_id=%s', (binding_a,))
            case.assertEqual(cur.fetchall(), [])
        old.rollback()
        scope(new)
        with new.cursor() as cur:
            cur.execute('SELECT id FROM cursor_checkpoints WHERE source_binding_id=%s', (binding_a,))
            case.assertEqual(cur.fetchall(), [])  # Neither old generation nor NULL legacy is visible.
            # A caller cannot insert an old generation directly, despite knowing its values.
            cur.execute('SAVEPOINT forged')
            with case.assertRaises(psycopg2.errors.InsufficientPrivilege):
                cur.execute("INSERT INTO cursor_checkpoints(id,tenant_id,workspace_id,source_binding_id,provider_key,binding_epoch,catalog_epoch,profile_epoch,cursor_payload,created_at,updated_at) VALUES (gen_random_uuid(),%s,%s,%s,'fake-source',%s,%s,%s,'{}',now(),now())",
                            (tenant, workspace, binding_a, *old_epochs))
            cur.execute('ROLLBACK TO SAVEPOINT forged')
            # A cannot write B even when it supplies B's real admission and job.
            cur.execute('SAVEPOINT foreign_source')
            try:
                cur.execute("SELECT * FROM public.source_scan_cursor_generation(%s,%s,%s,'fake-source',%s,%s)",
                            (tenant, workspace, binding_b, admission_b, job_b))
                case.assertEqual(cur.fetchall(), [])
            except psycopg2.errors.InsufficientPrivilege:
                pass
            cur.execute('ROLLBACK TO SAVEPOINT foreign_source')
            cur.execute('SAVEPOINT foreign_insert')
            with case.assertRaises(psycopg2.errors.InsufficientPrivilege):
                cur.execute("INSERT INTO cursor_checkpoints(id,tenant_id,workspace_id,source_binding_id,provider_key,binding_epoch,catalog_epoch,profile_epoch,cursor_payload,created_at,updated_at) VALUES (gen_random_uuid(),%s,%s,%s,'fake-source',%s,%s,%s,'{}',now(),now())",
                            (tenant, workspace, binding_b, *b_epochs))
            cur.execute('ROLLBACK TO SAVEPOINT foreign_insert')
            _insert(cur, '20000000-0000-4000-8000-000000000007', tenant, workspace, binding_a, new_admission, job_a, 'new')
        scope(b)
        with b.cursor() as cur:
            cur.execute('SELECT cursor_payload->>\'cursor\' FROM cursor_checkpoints WHERE id=%s', (b_cursor,))
            case.assertEqual(cur.fetchall(), [('independent',)])
        b.commit()
        new.commit()
        with admin.cursor() as cur:
            cur.execute('SELECT id::text FROM cursor_checkpoints WHERE id IN (%s,%s) ORDER BY id', (old_cursor, legacy_cursor))
            case.assertEqual(cur.fetchall(), [(old_cursor,), (legacy_cursor,)])
    finally:
        failures = []
        for connection in (old, new):
            if connection is not None:
                try: connection.rollback()
                except BaseException as error: failures.append(error)
                try: connection.close()
                except BaseException as error: failures.append(error)
        if failures:
            type(case).custody.unproven = True
            raise RuntimeError('cursor generation connection cleanup unproven') from failures[0]


def _provision(cur, role, tenant, workspace, binding):
    cur.execute("INSERT INTO source_scan_role_scopes(role_oid,role_name,tenant_id,workspace_id,source_binding_id,provider_key) SELECT oid::bigint,rolname,%s,%s,%s,'fake-source' FROM pg_roles WHERE rolname=%s", (tenant, workspace, binding, role))
    cur.execute('UPDATE source_scan_role_scopes SET active=true WHERE role_name=%s', (role,))


def _insert(cur, cursor_id, tenant, workspace, binding, admission, job, value):
    cur.execute("""INSERT INTO cursor_checkpoints
      (id,tenant_id,workspace_id,source_binding_id,provider_key,binding_epoch,catalog_epoch,profile_epoch,cursor_payload,created_at,updated_at)
      SELECT %s,%s,%s,%s,'fake-source',g.binding_epoch,g.catalog_epoch,g.profile_epoch,
        jsonb_build_object('cursor',%s::text),now(),now()
      FROM public.source_scan_cursor_generation(%s,%s,%s,'fake-source',%s,%s) g RETURNING id::text""",
      (cursor_id, tenant, workspace, binding, value, tenant, workspace, binding, admission, job))
    if cur.fetchall() != [(cursor_id,)]:
        raise AssertionError('cursor generation authority unavailable')
