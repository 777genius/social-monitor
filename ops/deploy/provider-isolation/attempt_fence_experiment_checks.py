"""Exercise per-attempt cursor fencing only in the disposable prototype cluster."""
from pathlib import Path
import threading
import time

import psycopg2

TENANT = '40000000-0000-4000-8000-000000000001'
WORKSPACE = '40000000-0000-4000-8000-000000000002'
A = '40000000-0000-4000-8000-000000000003'
B = '40000000-0000-4000-8000-000000000004'
ADMISSION_OLD = '40000000-0000-4000-8000-000000000005'
ADMISSION_NEW = '40000000-0000-4000-8000-000000000006'
ADMISSION_B = '40000000-0000-4000-8000-000000000007'
JOB_OLD = '40000000-0000-4000-8000-000000000008'
JOB_NEW = '40000000-0000-4000-8000-000000000009'
JOB_B = '40000000-0000-4000-8000-000000000010'


def check_attempt_fence(case):
    admin = case.connect(case.user)
    admin.autocommit = True
    old = new = other = revoker = stale = None
    worker = None
    done = threading.Event()
    errors = []
    try:
        with admin.cursor() as cur:
            cur.execute((Path(__file__).resolve().parent / 'postgres-attempt-fence-prototype.sql').read_text())
            _admit(cur, 'attempt_fence_old', ADMISSION_OLD, A, JOB_OLD)
            _admit(cur, 'attempt_fence_b', ADMISSION_B, B, JOB_B)
            cur.execute("INSERT INTO attempt_fence_test.cursors VALUES (%s,%s,%s,'a-initial'),(%s,%s,%s,'b-initial')",
                        (TENANT, WORKSPACE, A, TENANT, WORKSPACE, B))
            cur.execute("SELECT has_function_privilege('public','attempt_fence_test.authorized(uuid,uuid,uuid)','EXECUTE')")
            case.assertEqual(cur.fetchone(), (False,))
        old, new, other, revoker = (case.connect(role) for role in
                                    ('attempt_fence_old', 'attempt_fence_new', 'attempt_fence_b', case.user))
        # Establish a repeatable-read snapshot before retirement, without
        # touching and therefore locking the admission itself.
        stale = case.connect('attempt_fence_old')
        stale.set_session(isolation_level='REPEATABLE READ')
        with stale.cursor() as cur:
            cur.execute('SELECT txid_current_snapshot()')
            case.assertIsNotNone(cur.fetchone())
        with old.cursor() as cur:
            cur.execute("SELECT set_config('social_monitor.tenant_id',%s,true),set_config('social_monitor.workspace_id',%s,true),set_config('social_monitor.source_admission',%s,true)", (TENANT, WORKSPACE, ADMISSION_B))
            cur.execute('SELECT payload FROM attempt_fence_test.cursors WHERE binding=%s', (B,))
            case.assertEqual(cur.fetchall(), [])
            cur.execute('SAVEPOINT no_role_switch')
            with case.assertRaises(psycopg2.errors.InsufficientPrivilege):
                cur.execute('SET LOCAL ROLE attempt_fence_b')
            cur.execute('ROLLBACK TO SAVEPOINT no_role_switch')
            cur.execute('SAVEPOINT no_mapping_access')
            with case.assertRaises(psycopg2.errors.InsufficientPrivilege):
                cur.execute('UPDATE attempt_fence_test.role_attempts SET admission=%s', (ADMISSION_B,))
            cur.execute('ROLLBACK TO SAVEPOINT no_mapping_access')
            # Raw SQL invokes the restrictive guard and retains this exact
            # admission lock until this transaction ends.
            cur.execute('SELECT payload FROM attempt_fence_test.cursors WHERE binding=%s', (A,))
            case.assertEqual(cur.fetchall(), [('a-initial',)])
        # Timeout cannot be mistaken for successful retirement or permit a new
        # active admission; the transaction is rolled back before retry.
        with revoker.cursor() as cur:
            cur.execute("SET LOCAL lock_timeout='250ms'")
            with case.assertRaises(psycopg2.errors.LockNotAvailable):
                cur.execute('UPDATE attempt_fence_test.admissions SET active=false WHERE id=%s', (ADMISSION_OLD,))
        revoker.rollback()
        with admin.cursor() as cur:
            cur.execute('SELECT active FROM attempt_fence_test.admissions WHERE id=%s', (ADMISSION_OLD,))
            case.assertEqual(cur.fetchone(), (True,))
            with case.assertRaises(psycopg2.errors.UniqueViolation):
                cur.execute('INSERT INTO attempt_fence_test.admissions VALUES (%s,%s,%s,%s,%s,true)',
                            (ADMISSION_NEW, TENANT, WORKSPACE, A, JOB_NEW))
        def rotate():
            try:
                with revoker.cursor() as cur:
                    cur.execute('UPDATE attempt_fence_test.admissions SET active=false WHERE id=%s', (ADMISSION_OLD,))
                    if cur.rowcount != 1: raise RuntimeError('old admission not retired')
                    _admit(cur, 'attempt_fence_new', ADMISSION_NEW, A, JOB_NEW)
                revoker.commit()
            except BaseException as error:
                errors.append(error)
                try: revoker.rollback()
                except BaseException as rollback_error: errors.append(rollback_error)
            finally:
                done.set()
        worker = threading.Thread(target=rotate, daemon=True)
        worker.start()
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            with admin.cursor() as cur:
                cur.execute("SELECT wait_event_type='Lock' FROM pg_stat_activity WHERE pid=%s", (revoker.get_backend_pid(),))
                row = cur.fetchone()
            if row and row[0]: break
            if done.is_set(): raise AssertionError('revocation did not wait for old transaction')
            time.sleep(0.02)
        else:
            raise AssertionError('revocation did not reach admission lock')
        with other.cursor() as cur:
            cur.execute("UPDATE attempt_fence_test.cursors SET payload='b-independent' WHERE binding=%s RETURNING payload", (B,))
            case.assertEqual(cur.fetchall(), [('b-independent',)])
        other.commit()
        case.assertFalse(done.is_set())
        old.commit()
        case.assertTrue(done.wait(5), 'rotation did not finish')
        case.assertEqual(errors, [])
        # A stale MVCC snapshot must not turn the retired login into a writer,
        # even if the successor's admission and job are known to that login.
        with stale.cursor() as cur:
            cur.execute("SELECT set_config('social_monitor.source_admission',%s,true)", (ADMISSION_NEW,))
            with case.assertRaises(psycopg2.errors.SerializationFailure):
                cur.execute("UPDATE attempt_fence_test.cursors SET payload='stale-snapshot' WHERE binding=%s", (A,))
        stale.rollback()
        # Same still-connected old session cannot borrow its successor's admission.
        with old.cursor() as cur:
            cur.execute("SELECT set_config('social_monitor.source_admission',%s,true)", (ADMISSION_NEW,))
            cur.execute('SELECT payload FROM attempt_fence_test.cursors WHERE binding=%s', (A,))
            case.assertEqual(cur.fetchall(), [])
            cur.execute("UPDATE attempt_fence_test.cursors SET payload='stale' WHERE binding=%s", (A,))
            case.assertEqual(cur.rowcount, 0)
            cur.execute('SAVEPOINT stale_insert')
            with case.assertRaises(psycopg2.errors.InsufficientPrivilege):
                cur.execute("INSERT INTO attempt_fence_test.cursors VALUES (%s,%s,%s,'stale')", (TENANT, WORKSPACE, A))
            cur.execute('ROLLBACK TO SAVEPOINT stale_insert')
        old.rollback()
        with new.cursor() as cur:
            cur.execute('SELECT payload FROM attempt_fence_test.cursors WHERE binding=%s', (A,))
            case.assertEqual(cur.fetchall(), [('a-initial',)])
            cur.execute("UPDATE attempt_fence_test.cursors SET payload='new-attempt' WHERE binding=%s RETURNING payload", (A,))
            case.assertEqual(cur.fetchall(), [('new-attempt',)])
        new.commit()
        with admin.cursor() as cur:
            with case.assertRaises(psycopg2.errors.CheckViolation):
                cur.execute('UPDATE attempt_fence_test.role_attempts SET admission=%s WHERE role_name=%s', (ADMISSION_NEW, 'attempt_fence_old'))
            with case.assertRaises(psycopg2.errors.CheckViolation):
                cur.execute('UPDATE attempt_fence_test.admissions SET active=true WHERE id=%s', (ADMISSION_OLD,))
    finally:
        failures = []
        for connection in (old, other, stale):
            if connection is not None:
                try: connection.rollback()
                except BaseException as error: failures.append(error)
        if worker is not None and worker.is_alive():
            try: revoker.cancel()
            except BaseException as error: failures.append(error)
            worker.join(timeout=5)
            if worker.is_alive(): failures.append(RuntimeError('attempt revoker did not close'))
        for connection in (old, new, other, revoker, stale, admin):
            if connection is not None and not (connection is revoker and worker is not None and worker.is_alive()):
                try: connection.close()
                except BaseException as error: failures.append(error)
        if failures:
            type(case).custody.unproven = True
            raise RuntimeError('attempt-fence cleanup unproven') from failures[0]


def _admit(cur, role, admission, binding, job):
    cur.execute('INSERT INTO attempt_fence_test.admissions VALUES (%s,%s,%s,%s,%s,true)',
                (admission, TENANT, WORKSPACE, binding, job))
    cur.execute('INSERT INTO attempt_fence_test.role_attempts(role_oid,role_name,admission,tenant,workspace,binding,job) '
                'SELECT oid,rolname,%s,%s,%s,%s,%s FROM pg_catalog.pg_roles WHERE rolname=%s',
                (admission, TENANT, WORKSPACE, binding, job, role))
    if cur.rowcount != 1: raise RuntimeError('synthetic attempt role missing')
