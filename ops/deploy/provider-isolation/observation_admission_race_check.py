"""Exercise raw observation INSERT/revocation races on a disposable database."""
import uuid

import psycopg2
import cursor_generation_sql_check as fixture

DATABASE = 'test_observation_admission_race'


def check_observation_admission_race(case):
    bootstrap = case.connect(case.user, 'postgres')
    bootstrap.autocommit = True
    admin = a = b = revoker = None
    roles = []
    created = False
    try:
        with bootstrap.cursor() as cur:
            names = (fixture.OWNER, fixture.SYSTEM, fixture.OLD, fixture.ROTATED, fixture.NEW, fixture.OTHER)
            for role in names:
                cur.execute('SELECT 1 FROM pg_roles WHERE rolname=%s', (role,))
                if cur.fetchone() is not None: raise RuntimeError('synthetic observation role unexpectedly exists')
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
        for isolation in ('READ COMMITTED', 'REPEATABLE READ'):
            a.set_session(isolation_level=isolation)
            b.set_session(isolation_level=isolation)
            for kind in ('batch', 'inbox'):
                _revocation_first(case, a, revoker, kind)
                with admin.cursor() as cur:
                    cur.execute("INSERT INTO source_scan_admissions(id,tenant_id,workspace_id,source_binding_id,provider_key,scan_job_id,acquired_at) VALUES (%s,%s,%s,%s,'fake-source',%s,now())", (fixture.ADMISSION_A, fixture.TENANT, fixture.WORKSPACE, fixture.A, fixture.JOB_A))
                _race(case, admin, a, b, revoker, kind)
                with admin.cursor() as cur:
                    cur.execute("INSERT INTO source_scan_admissions(id,tenant_id,workspace_id,source_binding_id,provider_key,scan_job_id,acquired_at) VALUES (%s,%s,%s,%s,'fake-source',%s,now())", (fixture.ADMISSION_A, fixture.TENANT, fixture.WORKSPACE, fixture.A, fixture.JOB_A))
            if isolation == 'READ COMMITTED':
                _seal_race(case, admin, a, b, revoker)
                with admin.cursor() as cur:
                    cur.execute("INSERT INTO source_scan_admissions(id,tenant_id,workspace_id,source_binding_id,provider_key,scan_job_id,acquired_at) VALUES (%s,%s,%s,%s,'fake-source',%s,now())", (fixture.ADMISSION_A, fixture.TENANT, fixture.WORKSPACE, fixture.A, fixture.JOB_A))
            with admin.cursor() as cur:
                cur.execute('TRUNCATE source_observation_inbox,source_observation_batches')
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
            raise RuntimeError('observation race cleanup unproven') from failures[0]


def _setup(admin):
    migration = (fixture.REPO / 'prisma/migrations/20261228120000_scan_source_admission/migration.sql').read_text()
    segment = migration[migration.index('CREATE TABLE "source_observation_inbox"'):
                        migration.index('-- Candidate per-item receipt.')]
    generation = migration[migration.index('CREATE FUNCTION public."source_observation_generation_matches"'):
                           migration.index('CREATE TABLE "source_scan_admissions"')]
    with admin.cursor() as cur:
        cur.execute(f'SET ROLE {fixture.OWNER}')
        cur.execute(generation)
        cur.execute(segment)
        cur.execute('RESET ROLE')
        for role in (fixture.OLD, fixture.OTHER):
            cur.execute(f'GRANT SELECT,INSERT,UPDATE ON source_observation_batches TO {role}; GRANT SELECT,INSERT ON source_observation_inbox TO {role}')
            cur.execute(f'GRANT EXECUTE ON FUNCTION public.source_observation_generation_matches(uuid,uuid,uuid,text,uuid,uuid,uuid) TO {role}')
            cur.execute(f'GRANT UPDATE(id) ON source_scan_admissions TO {role}')
            cur.execute(f'GRANT EXECUTE ON FUNCTION public.source_active_admission_matches(uuid,uuid,uuid,uuid) TO {role}')


def _insert_batch(cur, binding, job):
    cur.execute("INSERT INTO source_observation_batches(id,tenant_id,workspace_id,source_binding_id,scan_job_id,provider_key,observed_at,item_count,payload_digest) VALUES (%s,%s,%s,%s,%s,'fake-source','2026-01-01T00:00:00Z',1,%s)",
                (str(uuid.uuid4()), fixture.TENANT, fixture.WORKSPACE, binding, job, '0' * 64))


def _insert_inbox(cur, binding, job):
    cur.execute("INSERT INTO source_observation_inbox(id,tenant_id,workspace_id,source_binding_id,scan_job_id,provider_key,external_id,observed_at,payload) VALUES (%s,%s,%s,%s,%s,'fake-source','synthetic','2026-01-01T00:00:00Z','{}')",
                (str(uuid.uuid4()), fixture.TENANT, fixture.WORKSPACE, binding, job))


def _seal_race(case, admin, a, b, revoker):
    def seal(cur, job):
        cur.execute('UPDATE source_observation_batches SET sealed=true WHERE scan_job_id=%s', (job,))
        return cur.rowcount

    try:
        # An already-started revocation must prevent a new seal.
        with revoker.cursor() as cur:
            cur.execute('DELETE FROM source_scan_admissions WHERE id=%s', (fixture.ADMISSION_A,))
            case.assertEqual(cur.rowcount, 1)
        fixture._scope(a)
        with a.cursor() as cur:
            cur.execute("SET LOCAL lock_timeout='250ms'")
            with case.assertRaises(psycopg2.errors.LockNotAvailable):
                seal(cur, fixture.JOB_A)
        a.rollback()
        revoker.commit()
        fixture._scope(a)
        with a.cursor() as cur:
            case.assertEqual(seal(cur, fixture.JOB_A), 0)
        a.rollback()
        with admin.cursor() as cur:
            cur.execute("INSERT INTO source_scan_admissions(id,tenant_id,workspace_id,source_binding_id,provider_key,scan_job_id,acquired_at) VALUES (%s,%s,%s,%s,'fake-source',%s,now())", (fixture.ADMISSION_A, fixture.TENANT, fixture.WORKSPACE, fixture.A, fixture.JOB_A))

        # A started seal must finish before its revocation, without blocking B.
        fixture._scope(a)
        with a.cursor() as cur:
            case.assertEqual(seal(cur, fixture.JOB_A), 1)
        with revoker.cursor() as cur:
            cur.execute("SET LOCAL lock_timeout='250ms'")
            with case.assertRaises(psycopg2.errors.LockNotAvailable):
                cur.execute('DELETE FROM source_scan_admissions WHERE id=%s', (fixture.ADMISSION_A,))
        revoker.rollback()
        fixture._scope(b)
        with b.cursor() as cur:
            cur.execute("SET LOCAL statement_timeout='3s'")
            case.assertEqual(seal(cur, fixture.JOB_B), 1)
        b.commit()
        a.commit()
        with revoker.cursor() as cur:
            cur.execute('DELETE FROM source_scan_admissions WHERE id=%s', (fixture.ADMISSION_A,))
            case.assertEqual(cur.rowcount, 1)
        revoker.commit()
    finally:
        for connection in (a, b, revoker): connection.rollback()


def _revocation_first(case, a, revoker, kind):
    try:
        with revoker.cursor() as cur:
            cur.execute('DELETE FROM source_scan_admissions WHERE id=%s', (fixture.ADMISSION_A,))
            case.assertEqual(cur.rowcount, 1)
        fixture._scope(a)
        with a.cursor() as cur:
            cur.execute("SET LOCAL lock_timeout='250ms'")
            with case.assertRaises(psycopg2.errors.LockNotAvailable):
                (_insert_batch if kind == 'batch' else _insert_inbox)(cur, fixture.A, fixture.JOB_A)
        a.rollback()
        revoker.commit()
        fixture._scope(a)
        with a.cursor() as cur:
            with case.assertRaises(psycopg2.errors.InsufficientPrivilege):
                (_insert_batch if kind == 'batch' else _insert_inbox)(cur, fixture.A, fixture.JOB_A)
    finally:
        a.rollback()
        revoker.rollback()


def _race(case, admin, a, b, revoker, kind):
    # The INSERT retains the admission until commit. The independent source
    # must still progress while revocation of this admission waits.
    try:
        fixture._scope(a)
        with a.cursor() as cur:
            cur.execute("SET LOCAL statement_timeout='3s'")
            (_insert_batch if kind == 'batch' else _insert_inbox)(cur, fixture.A, fixture.JOB_A)
        with revoker.cursor() as cur:
            cur.execute("SET LOCAL lock_timeout='250ms'")
            with case.assertRaises(psycopg2.errors.LockNotAvailable):
                cur.execute('DELETE FROM source_scan_admissions WHERE id=%s', (fixture.ADMISSION_A,))
        revoker.rollback()
        fixture._scope(b)
        with b.cursor() as cur:
            cur.execute("SET LOCAL statement_timeout='3s'")
            (_insert_batch if kind == 'batch' else _insert_inbox)(cur, fixture.B, fixture.JOB_B)
        b.commit()
        a.commit()
        with revoker.cursor() as cur:
            cur.execute('DELETE FROM source_scan_admissions WHERE id=%s', (fixture.ADMISSION_A,))
            case.assertEqual(cur.rowcount, 1)
        revoker.commit()
        with admin.cursor() as cur:
            table = 'source_observation_batches' if kind == 'batch' else 'source_observation_inbox'
            cur.execute(f'SELECT source_binding_id::text FROM {table} ORDER BY source_binding_id')
            case.assertEqual(cur.fetchall(), [(fixture.A,), (fixture.B,)])
        fixture._scope(a)
        with a.cursor() as cur:
            with case.assertRaises(psycopg2.errors.InsufficientPrivilege):
                (_insert_batch if kind == 'batch' else _insert_inbox)(cur, fixture.A, fixture.JOB_A)
    finally:
        for connection in (a, b, revoker): connection.rollback()
