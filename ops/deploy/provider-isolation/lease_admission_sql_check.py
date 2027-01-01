"""Race actual lease RLS against revocation in the disposable cluster."""
from pathlib import Path
import threading
import time
import uuid

import psycopg2
import cursor_generation_sql_check as fixture

DATABASE = 'test_lease_admission_sql'
REPO = Path(__file__).resolve().parents[3]
LEASE_A = '60000000-0000-4000-8000-000000000001'
LEASE_B = '60000000-0000-4000-8000-000000000002'


def check_lease_admission_sql(case):
    bootstrap = case.connect(case.user, 'postgres')
    bootstrap.autocommit = True
    admin = a = b = revoker = None
    roles = []
    created = False
    try:
        with bootstrap.cursor() as cur:
            for role in (fixture.OWNER, fixture.SYSTEM, fixture.OLD, fixture.ROTATED, fixture.NEW, fixture.OTHER):
                cur.execute('SELECT 1 FROM pg_roles WHERE rolname=%s', (role,))
                if cur.fetchone() is not None: raise RuntimeError('synthetic lease role unexpectedly exists')
            for role in (fixture.OWNER, fixture.SYSTEM, fixture.OLD, fixture.ROTATED, fixture.NEW, fixture.OTHER):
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
        _lifecycle(case, admin, a)
        _deny_foreign(case, a)
        first = True
        for isolation in ('READ COMMITTED', 'REPEATABLE READ'):
            for operation in ('update', 'delete', 'insert'):
                if not first:
                    with admin.cursor() as cur: _admit_a(cur)
                first = False
                _race(case, admin, a, b, revoker, isolation, operation)
    finally:
        failures = []
        for connection in (a, b, revoker, admin):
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
            raise RuntimeError('lease admission cleanup unproven') from failures[0]


def _setup(admin):
    migration = (REPO / 'prisma/migrations/20261228120000_scan_source_admission/migration.sql').read_text()
    with admin.cursor() as cur:
        cur.execute('''CREATE TABLE scan_leases(id uuid PRIMARY KEY,tenant_id uuid NOT NULL,workspace_id uuid NOT NULL,
          scan_job_id uuid NOT NULL,worker_id text NOT NULL,fencing_token text NOT NULL,leased_at timestamptz NOT NULL,
          expires_at timestamptz NOT NULL,UNIQUE(tenant_id,workspace_id,scan_job_id))''')
        cur.execute(f'ALTER TABLE scan_leases OWNER TO {fixture.OWNER}; SET ROLE {fixture.OWNER}')
        cur.execute("SELECT to_regprocedure('public.source_active_job_admission_matches(uuid,uuid,uuid)')")
        if cur.fetchone()[0] is None:
            start = migration.index('CREATE FUNCTION public."source_active_job_admission_matches"')
            revoke = migration.index('REVOKE ALL ON FUNCTION public."source_active_job_admission_matches"', start)
            cur.execute(migration[start:migration.index(';', revoke) + 1])
        start = migration.index('ALTER TABLE "scan_leases" ENABLE ROW LEVEL SECURITY;')
        policy = migration.index('CREATE POLICY "source_scope" ON "scan_leases" AS RESTRICTIVE', start)
        cur.execute(migration[start:migration.index(';', policy) + 1])
        cur.execute('CREATE POLICY tenant_isolation ON scan_leases USING (public.social_monitor_rls_workspace_match(tenant_id,workspace_id)) '
                    'WITH CHECK (public.social_monitor_rls_workspace_match(tenant_id,workspace_id))')
        cur.execute('RESET ROLE')
        for role in (fixture.OLD, fixture.OTHER):
            cur.execute(f'GRANT SELECT,INSERT,UPDATE,DELETE ON scan_leases TO {role}; GRANT INSERT,DELETE,UPDATE(id) ON source_scan_admissions TO {role}')
            cur.execute(f'GRANT EXECUTE ON FUNCTION public.source_active_job_admission_matches(uuid,uuid,uuid) TO {role}')
        cur.execute("SELECT has_function_privilege('public','public.source_active_job_admission_matches(uuid,uuid,uuid)','EXECUTE')")
        if cur.fetchone() != (False,): raise AssertionError('lease predicate grants PUBLIC execute')
        _insert(cur, LEASE_B, fixture.JOB_B)


def _insert(cur, lease, job):
    cur.execute("INSERT INTO scan_leases VALUES (%s,%s,%s,%s,'synthetic','synthetic',now(),now()+interval '1 hour') RETURNING id::text",
                (lease, fixture.TENANT, fixture.WORKSPACE, job))
    if cur.fetchall() != [(lease,)]: raise AssertionError('synthetic lease insert not accepted')


def _admit_a(cur):
    cur.execute("INSERT INTO source_scan_admissions(id,tenant_id,workspace_id,source_binding_id,provider_key,scan_job_id,acquired_at) VALUES (%s,%s,%s,%s,'fake-source',%s,now())",
                (fixture.ADMISSION_A, fixture.TENANT, fixture.WORKSPACE, fixture.A, fixture.JOB_A))


def _lifecycle(case, admin, a):
    with admin.cursor() as cur:
        cur.execute('DELETE FROM source_scan_admissions WHERE id=%s', (fixture.ADMISSION_A,))
    fixture._scope(a)
    try:
        with a.cursor() as cur:
            _admit_a(cur)
            _insert(cur, LEASE_A, fixture.JOB_A)
        a.commit()
        fixture._scope(a)
        with a.cursor() as cur:
            cur.execute('DELETE FROM scan_leases WHERE id=%s RETURNING id::text', (LEASE_A,))
            case.assertEqual(cur.fetchall(), [(LEASE_A,)])
            cur.execute('DELETE FROM source_scan_admissions WHERE id=%s RETURNING id::text', (fixture.ADMISSION_A,))
            case.assertEqual(cur.fetchall(), [(fixture.ADMISSION_A,)])
        a.commit()
    finally: a.rollback()
    with admin.cursor() as cur:
        _admit_a(cur)
        _insert(cur, LEASE_A, fixture.JOB_A)


def _deny_foreign(case, a):
    fixture._scope(a)
    try:
        with a.cursor() as cur:
            cur.execute('UPDATE scan_leases SET worker_id=%s WHERE id=%s', ('forged', LEASE_B))
            case.assertEqual(cur.rowcount, 0)
            cur.execute('SAVEPOINT foreign_insert')
            with case.assertRaises(psycopg2.errors.InsufficientPrivilege):
                _insert(cur, str(uuid.uuid4()), fixture.JOB_B)
            cur.execute('ROLLBACK TO SAVEPOINT foreign_insert')
            cur.execute('SAVEPOINT immutable_admission')
            with case.assertRaises(psycopg2.errors.CheckViolation):
                cur.execute('UPDATE source_scan_admissions SET id=%s WHERE id=%s', (str(uuid.uuid4()), fixture.ADMISSION_A))
            cur.execute('ROLLBACK TO SAVEPOINT immutable_admission')
    finally: a.rollback()


def _race(case, admin, a, b, revoker, isolation, operation):
    done = threading.Event()
    errors = []
    thread = None
    with a.cursor() as cur: cur.execute(f'SET TRANSACTION ISOLATION LEVEL {isolation}')
    fixture._scope(a)
    with a.cursor() as cur:
        if operation == 'update':
            cur.execute("UPDATE scan_leases SET worker_id='held' WHERE id=%s RETURNING id::text", (LEASE_A,))
            case.assertEqual(cur.fetchall(), [(LEASE_A,)])
        elif operation == 'delete':
            cur.execute('DELETE FROM scan_leases WHERE id=%s RETURNING id::text', (LEASE_A,))
            case.assertEqual(cur.fetchall(), [(LEASE_A,)])
        else: _insert(cur, LEASE_A, fixture.JOB_A)
    def revoke():
        try:
            with revoker.cursor() as cur:
                cur.execute('DELETE FROM source_scan_admissions WHERE id=%s', (fixture.ADMISSION_A,))
                if cur.rowcount != 1: raise RuntimeError('synthetic lease admission not revoked')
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
            if done.is_set(): raise AssertionError(f'{isolation} lease {operation} did not hold admission')
            time.sleep(0.02)
        else: raise AssertionError(f'{isolation} lease {operation} revocation did not wait')
        fixture._scope(b)
        with b.cursor() as cur:
            cur.execute("SET LOCAL statement_timeout='3s'")
            cur.execute("UPDATE scan_leases SET worker_id='independent' WHERE id=%s RETURNING id::text", (LEASE_B,))
            case.assertEqual(cur.fetchall(), [(LEASE_B,)])
        b.commit()
        case.assertFalse(done.is_set())
        a.commit()
        case.assertTrue(done.wait(5))
        case.assertEqual(errors, [])
        fixture._scope(a)
        with a.cursor() as cur:
            cur.execute("UPDATE scan_leases SET worker_id='stale' WHERE id=%s", (LEASE_A,))
            case.assertEqual(cur.rowcount, 0)
            cur.execute('SAVEPOINT stale_insert')
            with case.assertRaises(psycopg2.errors.InsufficientPrivilege): _insert(cur, str(uuid.uuid4()), fixture.JOB_A)
            cur.execute('ROLLBACK TO SAVEPOINT stale_insert')
        a.rollback()
    finally:
        try:
            try: a.rollback()
            finally: b.rollback()
            if thread is not None and thread.is_alive(): revoker.cancel()
            if thread is not None: thread.join(timeout=5)
            if thread is not None and thread.is_alive(): raise RuntimeError('lease revoker did not stop')
        except BaseException:
            type(case).custody.unproven = True
            raise
