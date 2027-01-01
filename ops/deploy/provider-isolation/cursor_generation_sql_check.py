"""Exercise the candidate's actual cursor SQL against a minimal disposable database."""
from pathlib import Path

import psycopg2

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
TENANT = '30000000-0000-4000-8000-000000000001'
WORKSPACE = '30000000-0000-4000-8000-000000000002'
A = '30000000-0000-4000-8000-000000000003'
B = '30000000-0000-4000-8000-000000000004'
CATALOG = '30000000-0000-4000-8000-000000000005'
PROFILE = '30000000-0000-4000-8000-000000000006'
JOB_A = '30000000-0000-4000-8000-000000000007'
JOB_B = '30000000-0000-4000-8000-000000000008'
ADMISSION_A = '30000000-0000-4000-8000-000000000009'
ADMISSION_B = '30000000-0000-4000-8000-000000000010'
OLD = 'cursor_sql_old'
ROTATED = 'cursor_sql_rotated'
NEW = 'cursor_sql_new'
OTHER = 'cursor_sql_other'
OWNER = 'social_monitor_public_schema_owner'
SYSTEM = 'social_monitor_tenant_system_runtime'


def check_cursor_generation_sql(case):
    bootstrap = case.connect(case.user, 'postgres')
    bootstrap.autocommit = True
    admin = old = rotated = new = other = editor = None
    created = []
    database_created = False
    try:
        with bootstrap.cursor() as cur:
            for role in (OWNER, SYSTEM, OLD, ROTATED, NEW, OTHER):
                cur.execute('SELECT 1 FROM pg_roles WHERE rolname=%s', (role,))
                if cur.fetchone() is not None:
                    raise RuntimeError('synthetic role unexpectedly exists')
            for role in (OWNER, SYSTEM, OLD, ROTATED, NEW, OTHER):
                cur.execute(f'CREATE ROLE {role} ' + ('NOLOGIN' if role in (OWNER, SYSTEM) else 'LOGIN NOINHERIT NOBYPASSRLS'))
                created.append(role)
            cur.execute('CREATE DATABASE test_cursor_generation_sql')
            database_created = True
        admin = case.connect(case.user, 'test_cursor_generation_sql')
        admin.autocommit = True
        _schema(admin)
        old, rotated, new, other = (case.connect(role, 'test_cursor_generation_sql') for role in (OLD, ROTATED, NEW, OTHER))
        editor = case.connect(case.user, 'test_cursor_generation_sql')
        _run(case, admin, old, rotated, new, other, editor)
    finally:
        failures = []
        for connection in (old, rotated, new, other, editor, admin):
            if connection is not None:
                try: connection.close()
                except BaseException as error: failures.append(error)
        try:
            with bootstrap.cursor() as cur:
                if database_created:
                    cur.execute('DROP DATABASE test_cursor_generation_sql')
                for role in reversed(created):
                    cur.execute(f'DROP ROLE {role}')
        except BaseException as error:
            failures.append(error)
        try: bootstrap.close()
        except BaseException as error: failures.append(error)
        if failures:
            type(case).custody.unproven = True
            raise RuntimeError('synthetic cursor SQL cleanup unproven') from failures[0]


def _schema(admin):
    candidate = (REPO / 'prisma/migrations/20261228120000_scan_source_admission/migration.sql').read_text()
    tenant_sql = (REPO / 'prisma/migrations/20260723153000_tenant_row_level_security/migration.sql').read_text()
    authority = candidate[candidate.index('ALTER TABLE "source_bindings" ADD COLUMN'):
                          candidate.index('-- Historical staged data')]
    admission = candidate[candidate.index('CREATE TABLE "source_scan_admissions"'):
                          candidate.index('-- A job lease is usable')]
    cursor = candidate[candidate.index('ALTER TABLE "cursor_checkpoints" ADD COLUMN "provider_key"'):
                       candidate.index('ALTER TABLE "scan_attempts" ENABLE ROW LEVEL SECURITY')]
    with admin.cursor() as cur:
        cur.execute(f'GRANT USAGE,CREATE ON SCHEMA public TO {OWNER}')
        cur.execute(tenant_sql[tenant_sql.index('CREATE OR REPLACE FUNCTION public.social_monitor_rls_system_access()'):
                               tenant_sql.index('DO $tenant_root_rls$')])
        cur.execute('''CREATE TABLE source_bindings(id uuid PRIMARY KEY,tenant_id uuid,workspace_id uuid,interest_id uuid,
          source_catalog_entry_id uuid,capability_profile_version int,status text,config jsonb,cursor_reset_requested_at timestamptz,deleted_at timestamptz);
          CREATE TABLE source_catalog_entries(id uuid PRIMARY KEY,provider_key text,acquisition_mode text,readiness text);
          CREATE TABLE capability_profiles(id uuid PRIMARY KEY,source_id uuid,version int,schema_version int,config jsonb);
          CREATE TABLE cursor_checkpoints(id uuid PRIMARY KEY,tenant_id uuid,workspace_id uuid,source_binding_id uuid,
          cursor_payload jsonb,created_at timestamptz DEFAULT now(),updated_at timestamptz DEFAULT now());
          CREATE UNIQUE INDEX cursor_checkpoints_tenant_id_source_binding_id_key ON cursor_checkpoints(tenant_id,source_binding_id)''')
        for table in ('source_bindings', 'source_catalog_entries', 'capability_profiles', 'cursor_checkpoints'):
            cur.execute(f'ALTER TABLE {table} OWNER TO {OWNER}')
        cur.execute(f'SET ROLE {OWNER}')
        cur.execute(authority)
        cur.execute(admission)
        cur.execute(cursor)
        cur.execute('''CREATE POLICY tenant_isolation ON cursor_checkpoints
          USING (public.social_monitor_rls_workspace_match(tenant_id,workspace_id))
          WITH CHECK (public.social_monitor_rls_workspace_match(tenant_id,workspace_id))''')
        cur.execute('RESET ROLE')
        for role in (OLD, ROTATED, NEW, OTHER):
            cur.execute(f'GRANT USAGE ON SCHEMA public TO {role}; GRANT SELECT,INSERT,UPDATE ON cursor_checkpoints TO {role}; GRANT SELECT ON source_scan_admissions TO {role}')
            cur.execute(f'GRANT EXECUTE ON FUNCTION public.source_scan_scope_matches(uuid,uuid,uuid,text), public.source_scan_cursor_generation(uuid,uuid,uuid,text,uuid,uuid), public.source_scan_cursor_generation_matches(uuid,uuid,uuid,text,uuid,uuid,uuid), public.source_scan_cursor_admission_matches(uuid,uuid,uuid,text) TO {role}')
        cur.execute(f'GRANT UPDATE(id) ON source_scan_admissions TO {OLD}')
        cur.execute('''INSERT INTO source_catalog_entries(id,provider_key,acquisition_mode,readiness) VALUES (%s,'fake-source','test','ready');
          INSERT INTO capability_profiles(id,source_id,version,schema_version,config) VALUES (%s,%s,1,1,'{}')''', (CATALOG, PROFILE, CATALOG))
        for binding in (A, B):
            cur.execute("INSERT INTO source_bindings(id,tenant_id,workspace_id,interest_id,source_catalog_entry_id,capability_profile_version,status,config) VALUES (%s,%s,%s,%s,%s,1,'ENABLED','{}')", (binding, TENANT, WORKSPACE, TENANT, CATALOG))
        for role, binding in ((OLD, A), (OTHER, B)):
            _role(cur, role, binding)
        for admission, binding, job in ((ADMISSION_A, A, JOB_A), (ADMISSION_B, B, JOB_B)):
            cur.execute("INSERT INTO source_scan_admissions(id,tenant_id,workspace_id,source_binding_id,provider_key,scan_job_id,acquired_at) VALUES (%s,%s,%s,%s,'fake-source',%s,now())", (admission, TENANT, WORKSPACE, binding, job))
        cur.execute("INSERT INTO cursor_checkpoints(id,tenant_id,workspace_id,source_binding_id,cursor_payload) VALUES (gen_random_uuid(),%s,%s,%s,'{\"cursor\":\"legacy\"}')", (TENANT, WORKSPACE, A))
        cur.execute("SELECT has_function_privilege('public', 'public.source_scan_cursor_generation(uuid,uuid,uuid,text,uuid,uuid)', 'EXECUTE'), has_function_privilege('public', 'public.source_scan_cursor_generation_matches(uuid,uuid,uuid,text,uuid,uuid,uuid)', 'EXECUTE'), has_function_privilege('public', 'public.source_scan_cursor_admission_matches(uuid,uuid,uuid,text)', 'EXECUTE')")
        if cur.fetchone() != (False, False, False): raise AssertionError('cursor functions must not grant PUBLIC execute')
        cur.execute("SELECT has_function_privilege(%s, 'public.source_scan_cursor_generation_matches(uuid,uuid,uuid,text,uuid,uuid,uuid)', 'EXECUTE')", (OLD,))
        if cur.fetchone() != (True,): raise AssertionError('cursor role lacks generation policy grant')


def _role(cur, role, binding):
    cur.execute("INSERT INTO source_scan_role_scopes(role_oid,role_name,tenant_id,workspace_id,source_binding_id,provider_key) SELECT oid::bigint,rolname,%s,%s,%s,'fake-source' FROM pg_roles WHERE rolname=%s", (TENANT, WORKSPACE, binding, role))
    cur.execute('UPDATE source_scan_role_scopes SET active=true WHERE role_name=%s', (role,))


def _scope(connection):
    with connection.cursor() as cur:
        cur.execute("SELECT set_config('social_monitor.tenant_id',%s,true),set_config('social_monitor.workspace_id',%s,true)", (TENANT, WORKSPACE))


def _insert(cur, binding, admission, job, text):
    cur.execute('''INSERT INTO cursor_checkpoints(id,tenant_id,workspace_id,source_binding_id,provider_key,binding_epoch,catalog_epoch,profile_epoch,cursor_payload)
      SELECT gen_random_uuid(),%s,%s,%s,'fake-source',g.binding_epoch,g.catalog_epoch,g.profile_epoch,jsonb_build_object('cursor',%s::text)
      FROM public.source_scan_cursor_generation(%s,%s,%s,'fake-source',%s,%s) g RETURNING id::text''',
                (TENANT, WORKSPACE, binding, text, TENANT, WORKSPACE, binding, admission, job))
    rows = cur.fetchall()
    if len(rows) != 1: raise AssertionError('generation did not produce exactly one row')
    return rows[0][0]


def _upsert(cur, binding, admission, job, text):
    # Match the adapter's conflict key and admission-derived generation.
    cur.execute('''WITH generation AS MATERIALIZED (
        SELECT * FROM public.source_scan_cursor_generation(%s,%s,%s,'fake-source',%s,%s))
      INSERT INTO cursor_checkpoints AS cursor(id,tenant_id,workspace_id,source_binding_id,provider_key,
        binding_epoch,catalog_epoch,profile_epoch,cursor_payload)
      SELECT gen_random_uuid(),%s,%s,%s,'fake-source',g.binding_epoch,g.catalog_epoch,g.profile_epoch,
        jsonb_build_object('cursor',%s::text) FROM generation g
      ON CONFLICT (tenant_id,source_binding_id,provider_key,binding_epoch,catalog_epoch,profile_epoch)
      DO UPDATE SET cursor_payload=EXCLUDED.cursor_payload,updated_at=clock_timestamp()
      WHERE cursor.workspace_id=EXCLUDED.workspace_id RETURNING cursor.id::text''',
      (TENANT, WORKSPACE, binding, admission, job, TENANT, WORKSPACE, binding, text))
    rows = cur.fetchall()
    if len(rows) != 1: raise AssertionError('generation upsert did not return exactly one row')
    return rows[0][0]


def _run(case, admin, old, rotated, new, other, editor):
    with admin.cursor() as cur:
        with case.assertRaises(psycopg2.errors.CheckViolation):
            cur.execute('TRUNCATE source_scan_admissions')
    _scope(old)
    with old.cursor() as cur:
        cur.execute('SELECT id FROM cursor_checkpoints')
        case.assertEqual(cur.fetchall(), [])
        cur.execute('SAVEPOINT immutable_admission')
        with case.assertRaises(psycopg2.errors.CheckViolation):
            cur.execute('UPDATE source_scan_admissions SET id=id WHERE id=%s', (ADMISSION_A,))
        cur.execute('ROLLBACK TO SAVEPOINT immutable_admission')
        cur.execute('SAVEPOINT wrong_admission')
        with case.assertRaises(psycopg2.errors.InsufficientPrivilege):
            _insert(cur, A, ADMISSION_B, JOB_A, 'no-admission')
        cur.execute('ROLLBACK TO SAVEPOINT wrong_admission')
        cur.execute('SAVEPOINT wrong_job')
        with case.assertRaises(psycopg2.errors.InsufficientPrivilege):
            _insert(cur, A, ADMISSION_A, JOB_B, 'wrong-job')
        cur.execute('ROLLBACK TO SAVEPOINT wrong_job')
        old_id = _insert(cur, A, ADMISSION_A, JOB_A, 'old')
        cur.execute('SELECT binding_epoch::text,catalog_epoch::text,profile_epoch::text FROM cursor_checkpoints WHERE id=%s', (old_id,))
        epochs = cur.fetchone()
        case.assertIsNotNone(epochs)
    old.commit()
    _scope(other)
    with other.cursor() as cur:
        _insert(cur, B, ADMISSION_B, JOB_B, 'other')
    other.commit()
    # Direct SQL must retain admission custody too; the adapter is not the
    # security boundary. Revocation waits for an accepted cursor read.
    for statement in ('SELECT id FROM cursor_checkpoints WHERE id=%s',
                      'UPDATE cursor_checkpoints SET cursor_payload=cursor_payload WHERE id=%s RETURNING id'):
        _scope(old)
        with old.cursor() as cur:
            cur.execute(statement, (old_id,))
            case.assertEqual(len(cur.fetchall()), 1)
        try:
            with editor.cursor() as cur:
                cur.execute("SET LOCAL lock_timeout='250ms'")
                with case.assertRaises(psycopg2.errors.LockNotAvailable):
                    cur.execute('DELETE FROM source_scan_admissions WHERE id=%s', (ADMISSION_A,))
        finally:
            editor.rollback()
            old.rollback()
    # A cursor read holds the source authority until its transaction ends.
    # Reconfiguration cannot overtake it, while B remains independently readable.
    _scope(old)
    with old.cursor() as cur:
        cur.execute("SELECT * FROM public.source_scan_cursor_generation(%s,%s,%s,'fake-source',%s,%s)",
                    (TENANT, WORKSPACE, A, ADMISSION_A, JOB_A))
        case.assertEqual(len(cur.fetchall()), 1)
    try:
        with editor.cursor() as cur:
            cur.execute("SET LOCAL lock_timeout='250ms'")
            with case.assertRaises(psycopg2.errors.LockNotAvailable):
                cur.execute("UPDATE source_bindings SET config='{\"blocked\":true}'::jsonb WHERE id=%s", (A,))
        editor.rollback()
        _scope(other)
        with other.cursor() as cur:
            cur.execute("SELECT cursor_payload->>'cursor' FROM cursor_checkpoints")
            case.assertEqual(cur.fetchall(), [('other',)])
        other.commit()
    finally:
        editor.rollback()
        old.rollback()
    # Rotating credentials without changing the configuration retains cursor.
    with admin.cursor() as cur:
        cur.execute('UPDATE source_scan_role_scopes SET active=false WHERE role_name=%s', (OLD,))
        _role(cur, ROTATED, A)
    _scope(rotated)
    with rotated.cursor() as cur:
        cur.execute("SELECT cursor_payload->>'cursor' FROM cursor_checkpoints")
        case.assertEqual(cur.fetchall(), [('old',)])
    rotated.commit()
    with admin.cursor() as cur:
        cur.execute('DELETE FROM source_scan_admissions WHERE id=%s', (ADMISSION_A,))
        cur.execute('UPDATE source_scan_role_scopes SET active=false WHERE role_name=%s', (ROTATED,))
        cur.execute("UPDATE source_bindings SET config='{\"changed\":true}'::jsonb WHERE id=%s", (A,))
        _role(cur, NEW, A)
        cur.execute("INSERT INTO source_scan_admissions(id,tenant_id,workspace_id,source_binding_id,provider_key,scan_job_id,acquired_at) VALUES (%s,%s,%s,%s,'fake-source',%s,now())", (ADMISSION_A, TENANT, WORKSPACE, A, JOB_A))
    _scope(old)
    with old.cursor() as cur:
        cur.execute('SELECT id FROM cursor_checkpoints')
        case.assertEqual(cur.fetchall(), [])
        cur.execute('SAVEPOINT stale')
        with case.assertRaises(psycopg2.errors.InsufficientPrivilege):
            _insert(cur, A, ADMISSION_A, JOB_A, 'stale')
        cur.execute('ROLLBACK TO SAVEPOINT stale')
    old.rollback()
    _scope(new)
    with new.cursor() as cur:
        cur.execute('SELECT id FROM cursor_checkpoints')
        case.assertEqual(cur.fetchall(), [])
        cur.execute('SAVEPOINT forged')
        with case.assertRaises(psycopg2.errors.InsufficientPrivilege):
            cur.execute("INSERT INTO cursor_checkpoints(id,tenant_id,workspace_id,source_binding_id,provider_key,binding_epoch,catalog_epoch,profile_epoch,cursor_payload) VALUES (gen_random_uuid(),%s,%s,%s,'fake-source',%s,%s,%s,'{}')", (TENANT, WORKSPACE, A, *epochs))
        cur.execute('ROLLBACK TO SAVEPOINT forged')
        cur.execute('SAVEPOINT foreign_source')
        with case.assertRaises(psycopg2.errors.InsufficientPrivilege):
            _insert(cur, B, ADMISSION_B, JOB_B, 'forged')
        cur.execute('ROLLBACK TO SAVEPOINT foreign_source')
        new_id = _insert(cur, A, ADMISSION_A, JOB_A, 'new')
        case.assertEqual(_upsert(cur, A, ADMISSION_A, JOB_A, 'advanced'), new_id)
        cur.execute("SELECT cursor_payload->>'cursor' FROM cursor_checkpoints")
        case.assertEqual(cur.fetchall(), [('advanced',)])
    _scope(other)
    with other.cursor() as cur:
        cur.execute("SELECT cursor_payload->>'cursor' FROM cursor_checkpoints")
        case.assertEqual(cur.fetchall(), [('other',)])
    other.commit()
    new.commit()
    with admin.cursor() as cur:
        cur.execute('SELECT count(*) FROM cursor_checkpoints WHERE source_binding_id=%s', (A,))
        case.assertEqual(cur.fetchone(), (3,))
