"""Exercise candidate-memory admission locks and maintenance in a disposable database."""
from pathlib import Path
import threading
import time
import uuid

import psycopg2
import cursor_generation_sql_check as fixture

DATABASE = 'test_candidate_memory_admission_sql'
REPO = Path(__file__).resolve().parents[3]
MAINTENANCE = 'candidate_memory_test_maintenance'
ROW_A = '70000000-0000-4000-8000-000000000001'
ROW_B = '70000000-0000-4000-8000-000000000002'


def check_candidate_memory_admission_sql(case):
    bootstrap = case.connect(case.user, 'postgres')
    bootstrap.autocommit = True
    admin = a = b = revoker = maintenance = None
    roles = []
    created = False
    try:
        with bootstrap.cursor() as cur:
            names = (fixture.OWNER, fixture.SYSTEM, fixture.OLD, fixture.ROTATED, fixture.NEW, fixture.OTHER, MAINTENANCE)
            for role in names:
                cur.execute('SELECT 1 FROM pg_roles WHERE rolname=%s', (role,))
                if cur.fetchone() is not None: raise RuntimeError('synthetic candidate-memory role unexpectedly exists')
            for role in names:
                cur.execute(f'CREATE ROLE {role} ' + ('NOLOGIN' if role in (fixture.OWNER, fixture.SYSTEM) else 'LOGIN NOINHERIT NOBYPASSRLS'))
                roles.append(role)
            cur.execute(f'CREATE DATABASE {DATABASE}')
            created = True
        admin = case.connect(case.user, DATABASE)
        admin.autocommit = True
        fixture._schema(admin)
        _setup(admin)
        a = case.connect(fixture.OLD, DATABASE)
        b = case.connect(fixture.OTHER, DATABASE)
        revoker = case.connect(case.user, DATABASE)
        maintenance = case.connect(MAINTENANCE, DATABASE)
        _deny_forgery_and_mutation(case, a)
        for index, operation in enumerate(('update', 'delete', 'insert')):
            if index:
                with admin.cursor() as cur: _admit_a(cur)
            _race(case, admin, a, b, revoker, operation)
        _maintenance(case, admin, a, maintenance)
    finally:
        failures = []
        for connection in (a, b, revoker, maintenance, admin):
            if connection is not None:
                try: connection.close()
                except BaseException as error: failures.append(error)
        if not type(case).custody.unproven and not failures:
            try:
                with bootstrap.cursor() as cur:
                    if created: cur.execute(f'DROP DATABASE {DATABASE}')
                    for role in reversed(roles): cur.execute(f'DROP ROLE {role}')
            except BaseException as error: failures.append(error)
        try: bootstrap.close()
        except BaseException as error: failures.append(error)
        if failures:
            type(case).custody.unproven = True
            raise RuntimeError('candidate-memory admission cleanup unproven') from failures[0]


def _setup(admin):
    migration = (REPO / 'prisma/migrations/20261228120000_scan_source_admission/migration.sql').read_text()
    start = migration.index('ALTER TABLE "source_candidate_memory" ENABLE ROW LEVEL SECURITY;')
    revoke = migration.index('REVOKE ALL ON FUNCTION public."purge_expired_source_candidate_memory"', start)
    segment = migration[start:migration.index(';', revoke) + 1]
    with admin.cursor() as cur:
        cur.execute('''CREATE TABLE source_candidate_memory(id uuid PRIMARY KEY,tenant_id uuid NOT NULL,workspace_id uuid NOT NULL,
          source_binding_id uuid NOT NULL,provider_key text NOT NULL,expires_at timestamptz NOT NULL,payload text NOT NULL)''')
        cur.execute(f'ALTER TABLE source_candidate_memory OWNER TO {fixture.OWNER}; SET ROLE {fixture.OWNER}')
        cur.execute(segment)
        cur.execute('CREATE POLICY tenant_isolation ON source_candidate_memory USING (public.social_monitor_rls_workspace_match(tenant_id,workspace_id)) '
                    'WITH CHECK (public.social_monitor_rls_workspace_match(tenant_id,workspace_id))')
        cur.execute('RESET ROLE')
        for role in (fixture.OLD, fixture.OTHER):
            cur.execute(f'GRANT SELECT,INSERT,UPDATE,DELETE ON source_candidate_memory TO {role}; GRANT UPDATE(id) ON source_scan_admissions TO {role}')
            cur.execute(f'GRANT EXECUTE ON FUNCTION public.source_active_admission_matches(uuid,uuid,uuid,uuid) TO {role}')
        cur.execute(f'GRANT USAGE ON SCHEMA public TO {MAINTENANCE}; GRANT EXECUTE ON FUNCTION public.purge_expired_source_candidate_memory(timestamptz,integer) TO {MAINTENANCE}')
        cur.execute("SELECT has_function_privilege('public','public.purge_expired_source_candidate_memory(timestamptz,integer)','EXECUTE')")
        if cur.fetchone() != (False,): raise AssertionError('candidate maintenance grants PUBLIC execute')
        _insert(cur, ROW_A, fixture.A, 'fake-source', True)
        _insert(cur, ROW_B, fixture.B, 'fake-source', False)


def _insert(cur, row_id, binding, provider, expired):
    cur.execute('INSERT INTO source_candidate_memory(id,tenant_id,workspace_id,source_binding_id,provider_key,expires_at,payload) '
                "VALUES (%s,%s,%s,%s,%s,now()+(CASE WHEN %s THEN interval '-1 day' ELSE interval '1 day' END),'synthetic') RETURNING id::text",
                (row_id, fixture.TENANT, fixture.WORKSPACE, binding, provider, expired))
    if cur.fetchall() != [(row_id,)]: raise AssertionError('synthetic candidate-memory insert not accepted')


def _admit_a(cur):
    cur.execute("INSERT INTO source_scan_admissions(id,tenant_id,workspace_id,source_binding_id,provider_key,scan_job_id,acquired_at) VALUES (%s,%s,%s,%s,'fake-source',%s,now())",
                (fixture.ADMISSION_A, fixture.TENANT, fixture.WORKSPACE, fixture.A, fixture.JOB_A))


def _deny_forgery_and_mutation(case, a):
    fixture._scope(a)
    try:
        with a.cursor() as cur:
            cur.execute('SAVEPOINT forged_provider')
            with case.assertRaises(psycopg2.errors.InsufficientPrivilege):
                _insert(cur, str(uuid.uuid4()), fixture.A, 'other-source', True)
            cur.execute('ROLLBACK TO SAVEPOINT forged_provider')
            cur.execute('SAVEPOINT immutable_admission')
            with case.assertRaises(psycopg2.errors.CheckViolation):
                cur.execute('UPDATE source_scan_admissions SET id=%s WHERE id=%s', (str(uuid.uuid4()), fixture.ADMISSION_A))
            cur.execute('ROLLBACK TO SAVEPOINT immutable_admission')
            for column, value in (('provider_key', 'other-source'), ('scan_job_id', fixture.JOB_B)):
                cur.execute('SAVEPOINT unauthorized_column')
                with case.assertRaises(psycopg2.errors.InsufficientPrivilege):
                    cur.execute(f'UPDATE source_scan_admissions SET {column}=%s WHERE id=%s', (value, fixture.ADMISSION_A))
                cur.execute('ROLLBACK TO SAVEPOINT unauthorized_column')
    finally: a.rollback()


def _race(case, admin, a, b, revoker, operation):
    done = threading.Event()
    errors = []
    thread = None
    fixture._scope(a)
    with a.cursor() as cur:
        if operation == 'update':
            cur.execute("UPDATE source_candidate_memory SET payload='held' WHERE id=%s RETURNING id::text", (ROW_A,))
            case.assertEqual(cur.fetchall(), [(ROW_A,)])
        elif operation == 'delete':
            cur.execute('DELETE FROM source_candidate_memory WHERE id=%s RETURNING id::text', (ROW_A,))
            case.assertEqual(cur.fetchall(), [(ROW_A,)])
        else: _insert(cur, ROW_A, fixture.A, 'fake-source', True)
    def revoke():
        try:
            with revoker.cursor() as cur:
                cur.execute('DELETE FROM source_scan_admissions WHERE id=%s', (fixture.ADMISSION_A,))
                if cur.rowcount != 1: raise RuntimeError('synthetic candidate-memory admission not revoked')
            revoker.commit()
        except BaseException as error:
            errors.append(error)
            try: revoker.rollback()
            except BaseException as rollback_error: errors.append(rollback_error)
        finally: done.set()
    try:
        thread = threading.Thread(target=revoke, daemon=True)
        thread.start()
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            with admin.cursor() as cur:
                cur.execute("SELECT wait_event_type='Lock' FROM pg_stat_activity WHERE pid=%s", (revoker.get_backend_pid(),))
                row = cur.fetchone()
            if row and row[0]: break
            if done.is_set(): raise AssertionError(f'candidate-memory {operation} did not hold admission')
            time.sleep(0.02)
        else: raise AssertionError(f'candidate-memory {operation} revocation did not wait')
        fixture._scope(b)
        with b.cursor() as cur:
            cur.execute("SET LOCAL statement_timeout='3s'")
            cur.execute("UPDATE source_candidate_memory SET payload='independent' WHERE id=%s RETURNING id::text", (ROW_B,))
            case.assertEqual(cur.fetchall(), [(ROW_B,)])
        b.commit()
        case.assertFalse(done.is_set())
        a.commit()
        case.assertTrue(done.wait(5))
        case.assertEqual(errors, [])
        fixture._scope(a)
        with a.cursor() as cur:
            cur.execute("UPDATE source_candidate_memory SET payload='stale' WHERE id=%s", (ROW_A,))
            case.assertEqual(cur.rowcount, 0)
            cur.execute('DELETE FROM source_candidate_memory WHERE id=%s', (ROW_A,))
            case.assertEqual(cur.rowcount, 0)
            cur.execute('SAVEPOINT stale_insert')
            with case.assertRaises(psycopg2.errors.InsufficientPrivilege):
                _insert(cur, str(uuid.uuid4()), fixture.A, 'fake-source', True)
            cur.execute('ROLLBACK TO SAVEPOINT stale_insert')
        a.rollback()
    finally:
        try:
            try: a.rollback()
            finally: b.rollback()
            if thread is not None and thread.is_alive(): revoker.cancel()
            if thread is not None: thread.join(timeout=5)
            if thread is not None and thread.is_alive(): raise RuntimeError('candidate-memory revoker did not stop')
        except BaseException:
            type(case).custody.unproven = True
            raise


def _maintenance(case, admin, a, maintenance):
    # Admission A has been revoked. Source role cannot call the maintenance
    # function; the isolated maintenance role cannot directly read the table.
    fixture._scope(a)
    try:
        with a.cursor() as cur:
            with case.assertRaises(psycopg2.errors.InsufficientPrivilege):
                cur.execute('SELECT public.purge_expired_source_candidate_memory(now(),1)')
    finally: a.rollback()
    try:
        with maintenance.cursor() as cur:
            cur.execute('SAVEPOINT direct_read')
            with case.assertRaises(psycopg2.errors.InsufficientPrivilege):
                cur.execute('SELECT * FROM source_candidate_memory')
            cur.execute('ROLLBACK TO SAVEPOINT direct_read')
            cur.execute('SELECT public.purge_expired_source_candidate_memory(now(),1)')
            case.assertEqual(cur.fetchone(), (1,))
        maintenance.commit()
    finally: maintenance.rollback()
    with admin.cursor() as cur:
        cur.execute('SELECT id::text FROM source_candidate_memory ORDER BY id')
        case.assertEqual(cur.fetchall(), [(ROW_B,)])
