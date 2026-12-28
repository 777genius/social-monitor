"""Private SQL API experiment; not a deployment or a production authority."""
import threading
import time
import uuid
from pathlib import Path

import psycopg2
import cursor_generation_sql_check as f
import observation_admission_race_check as observation

DB = 'test_observation_api'
AT = '2026-01-01T00:00:00Z'
NEXT_ADMISSION = '60000000-0000-4000-8000-000000000001'
NEXT_JOB = '60000000-0000-4000-8000-000000000002'


def call(cur, operation, binding, job, admission, provider='fake-source', count=1):
    args = [f.TENANT, f.WORKSPACE, binding, job, provider, admission]
    if operation == 'batch': args += [str(uuid.uuid4()), AT, count, '0' * 64]
    if operation == 'item': args += [str(uuid.uuid4()), str(uuid.uuid4()), AT, '{}']
    cur.execute('SELECT public.test_observation_' + operation + '(' + ','.join(['%s'] * len(args)) + ')', args)


def check(case):
    bootstrap = case.connect(case.user, 'postgres'); bootstrap.autocommit = True
    admin = a = b = revoke = sealer = successor = None
    roles = []; created = False
    try:
        with bootstrap.cursor() as cur:
            names = (f.OWNER, f.SYSTEM, f.OLD, f.ROTATED, f.NEW, f.OTHER)
            for role in names:
                cur.execute('SELECT 1 FROM pg_roles WHERE rolname=%s', (role,))
                if cur.fetchone(): raise RuntimeError('synthetic role already exists')
            for role in names:
                cur.execute(f'CREATE ROLE {role} ' + ('NOLOGIN' if role in (f.OWNER, f.SYSTEM) else 'LOGIN NOINHERIT NOBYPASSRLS'))
                roles.append(role)
            cur.execute(f'CREATE DATABASE {DB}'); created = True
        admin = case.connect(case.user, DB); admin.autocommit = True
        f._schema(admin); observation._setup(admin)
        with admin.cursor() as cur:
            cur.execute(f'SET ROLE {f.OWNER}')
            cur.execute((Path(__file__).parent / 'observation_api_prototype.sql').read_text())
            cur.execute('RESET ROLE')
            for role, binding, job, admission in ((f.OLD, f.A, f.JOB_A, f.ADMISSION_A),
                                                   (f.OTHER, f.B, f.JOB_B, f.ADMISSION_B),
                                                   (f.ROTATED, f.A, NEXT_JOB, NEXT_ADMISSION)):
                cur.execute("INSERT INTO test_observation_attempts(role_oid,role_name,admission_id,tenant_id,workspace_id,binding_id,job_id,provider_key) SELECT oid,rolname,%s,%s,%s,%s,%s,'fake-source' FROM pg_roles WHERE rolname=%s",
                            (admission, f.TENANT, f.WORKSPACE, binding, job, role))
                cur.execute(f'REVOKE ALL ON source_observation_inbox,source_observation_batches FROM {role}')
                for signature in ('batch(uuid,uuid,uuid,uuid,text,uuid,uuid,timestamptz,int,text)', 'item(uuid,uuid,uuid,uuid,text,uuid,uuid,text,timestamptz,jsonb)', 'seal(uuid,uuid,uuid,uuid,text,uuid)'):
                    cur.execute(f'GRANT EXECUTE ON FUNCTION public.test_observation_{signature} TO {role}')
        a = case.connect(f.OLD, DB); b = case.connect(f.OTHER, DB); revoke = case.connect(case.user, DB)
        sealer = case.connect(f.OTHER, DB)
        successor = case.connect(f.ROTATED, DB)
        _run(case, admin, a, b, revoke, sealer)
        _replacement(case, admin, a, successor)
    finally:
        failures = []
        for conn in (a, b, revoke, sealer, successor, admin):
            if conn is not None:
                try: conn.close()
                except BaseException as exc: failures.append(exc)
        if not type(case).custody.unproven and not failures:
            try:
                with bootstrap.cursor() as cur:
                    if created: cur.execute(f'DROP DATABASE {DB}')
                    for role in reversed(roles): cur.execute(f'DROP ROLE {role}')
            except BaseException as exc: failures.append(exc)
        try: bootstrap.close()
        except BaseException as exc: failures.append(exc)
        if failures:
            type(case).custody.unproven = True
            raise RuntimeError('synthetic API cleanup unproven') from failures[0]


def _run(case, admin, a, b, revoke, sealer):
    with admin.cursor() as cur:
        for statement in ('UPDATE test_observation_attempts SET job_id=job_id',
                          'DELETE FROM test_observation_attempts', 'TRUNCATE test_observation_attempts'):
            with case.assertRaises(psycopg2.errors.CheckViolation): cur.execute(statement)
    f._scope(a)
    with a.cursor() as cur:
        cur.execute("SET LOCAL statement_timeout='3s'; SET LOCAL lock_timeout='2s'")
        cur.execute('SAVEPOINT denied')
        with case.assertRaises(psycopg2.errors.InsufficientPrivilege): cur.execute('SELECT * FROM test_observation_attempts')
        cur.execute('ROLLBACK TO SAVEPOINT denied')
        for op in ('batch', 'item'):
            cur.execute('SAVEPOINT denied')
            with case.assertRaises(psycopg2.errors.InsufficientPrivilege):
                (observation._insert_batch if op == 'batch' else observation._insert_inbox)(cur, f.A, f.JOB_A)
            cur.execute('ROLLBACK TO SAVEPOINT denied')
        for table in ('source_observation_batches', 'source_observation_inbox'):
            for action in ('UPDATE', 'DELETE'):
                cur.execute('SAVEPOINT denied')
                sql = f'UPDATE {table} SET id=id' if action == 'UPDATE' else f'DELETE FROM {table}'
                with case.assertRaises(psycopg2.errors.InsufficientPrivilege): cur.execute(sql)
                cur.execute('ROLLBACK TO SAVEPOINT denied')
        for provider, job in (('wrong-source', f.JOB_A), ('fake-source', f.JOB_B)):
            cur.execute('SAVEPOINT denied')
            with case.assertRaises(psycopg2.errors.InsufficientPrivilege): call(cur, 'batch', f.A, job, f.ADMISSION_A, provider)
            cur.execute('ROLLBACK TO SAVEPOINT denied')
        call(cur, 'batch', f.A, f.JOB_A, f.ADMISSION_A)
    a.commit()
    f._scope(b)
    with b.cursor() as cur: call(cur, 'batch', f.B, f.JOB_B, f.ADMISSION_B)
    b.commit()
    with b.cursor() as cur: cur.execute('BEGIN ISOLATION LEVEL REPEATABLE READ')
    f._scope(b)
    with b.cursor() as cur:
        with case.assertRaises(psycopg2.errors.CheckViolation) as failure:
            call(cur, 'seal', f.B, f.JOB_B, f.ADMISSION_B)
        case.assertIn('requires read committed', str(failure.exception))
    b.rollback()
    f._scope(a)
    with a.cursor() as cur:
        cur.execute("SET LOCAL statement_timeout='3s'; SET LOCAL lock_timeout='2s'")
        cur.execute('SAVEPOINT count_mismatch')
        with case.assertRaises(psycopg2.errors.CheckViolation): call(cur, 'seal', f.A, f.JOB_A, f.ADMISSION_A)
        cur.execute('ROLLBACK TO SAVEPOINT count_mismatch')
        call(cur, 'item', f.A, f.JOB_A, f.ADMISSION_A)
    done = threading.Event(); errors = []
    def remove():
        try:
            with revoke.cursor() as cur:
                cur.execute("SET LOCAL statement_timeout='5s'")
                cur.execute('DELETE FROM source_scan_admissions WHERE id=%s', (f.ADMISSION_A,))
                if cur.rowcount != 1: raise RuntimeError('admission not removed')
            revoke.commit()
        except BaseException as exc:
            errors.append(exc)
            try: revoke.rollback()
            except BaseException as failure: errors.append(failure)
        finally: done.set()
    thread = threading.Thread(target=remove, daemon=True); thread.start()
    try:
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            with admin.cursor() as cur:
                cur.execute("SELECT wait_event_type='Lock' FROM pg_stat_activity WHERE pid=%s", (revoke.get_backend_pid(),))
                row = cur.fetchone()
            if row and row[0]: break
            if done.is_set(): raise AssertionError('revoke bypassed admission lock')
            time.sleep(.02)
        else: raise AssertionError('revoke did not wait')
        f._scope(b)
        with b.cursor() as cur:
            cur.execute("SET LOCAL statement_timeout='3s'; SET LOCAL lock_timeout='2s'")
            call(cur, 'item', f.B, f.JOB_B, f.ADMISSION_B)
        _race_seal(case, admin, b, sealer)
        case.assertFalse(done.is_set())
        with a.cursor() as cur: call(cur, 'seal', f.A, f.JOB_A, f.ADMISSION_A)
        a.commit()
        case.assertTrue(done.wait(5)); case.assertEqual(errors, [])
        f._scope(a)
        with a.cursor() as cur:
            for op in ('batch', 'item', 'seal'):
                cur.execute('SAVEPOINT denied')
                with case.assertRaises(psycopg2.errors.InsufficientPrivilege): call(cur, op, f.A, f.JOB_A, f.ADMISSION_A)
                cur.execute('ROLLBACK TO SAVEPOINT denied')
        a.rollback()
        f._scope(b)
        with b.cursor() as cur:
            with case.assertRaises(psycopg2.errors.CheckViolation): call(cur, 'item', f.B, f.JOB_B, f.ADMISSION_B)
        b.rollback()
    finally:
        try:
            try: a.rollback()
            finally: b.rollback()
            if thread.is_alive(): revoke.cancel()
            thread.join(5)
            if thread.is_alive(): raise RuntimeError('revoker did not stop')
        except BaseException:
            type(case).custody.unproven = True
            raise


def _race_seal(case, admin, inserter, sealer):
    errors = []; done = threading.Event()
    def seal():
        try:
            f._scope(sealer)
            with sealer.cursor() as cur:
                cur.execute("SET LOCAL statement_timeout='5s'; SET LOCAL lock_timeout='4s'")
                call(cur, 'seal', f.B, f.JOB_B, f.ADMISSION_B)
            sealer.commit()
        except BaseException as exc:
            errors.append(exc)
            try: sealer.rollback()
            except BaseException as failure: errors.append(failure)
        finally: done.set()
    thread = threading.Thread(target=seal, daemon=True); thread.start()
    try:
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            with admin.cursor() as cur:
                cur.execute("SELECT wait_event_type='Lock' FROM pg_stat_activity WHERE pid=%s", (sealer.get_backend_pid(),))
                row = cur.fetchone()
            if row and row[0]: break
            if done.is_set(): raise AssertionError('seal did not wait for item transaction')
            time.sleep(.02)
        else: raise AssertionError('seal did not reach lock wait')
        inserter.commit()
        case.assertTrue(done.wait(5)); case.assertEqual(errors, [])
    finally:
        try:
            inserter.rollback()
            if thread.is_alive(): sealer.cancel()
            thread.join(5)
            if thread.is_alive(): raise RuntimeError('sealer did not stop')
        except BaseException:
            type(case).custody.unproven = True
            raise


def _replacement(case, admin, old, successor):
    with admin.cursor() as cur:
        cur.execute("INSERT INTO source_scan_admissions(id,tenant_id,workspace_id,source_binding_id,provider_key,scan_job_id,acquired_at) VALUES (%s,%s,%s,%s,'fake-source',%s,now())", (f.ADMISSION_A, f.TENANT, f.WORKSPACE, f.A, f.JOB_A))
        # Replace admission atomically but leave old scope active momentarily:
        # this isolates the per-attempt check from source-scope retirement.
        cur.execute('BEGIN')
        try:
            cur.execute('DELETE FROM source_scan_admissions WHERE id=%s', (f.ADMISSION_A,))
            case.assertEqual(cur.rowcount, 1)
            cur.execute("INSERT INTO source_scan_admissions(id,tenant_id,workspace_id,source_binding_id,provider_key,scan_job_id,acquired_at) VALUES (%s,%s,%s,%s,'fake-source',%s,now())", (NEXT_ADMISSION, f.TENANT, f.WORKSPACE, f.A, NEXT_JOB))
            cur.execute('COMMIT')
        except BaseException:
            cur.execute('ROLLBACK')
            raise
    f._scope(old)
    with old.cursor() as cur:
        # Knowing the successor's exact admission and job is insufficient.
        for op in ('batch', 'item', 'seal'):
            cur.execute('SAVEPOINT denied')
            with case.assertRaises(psycopg2.errors.InsufficientPrivilege): call(cur, op, f.A, NEXT_JOB, NEXT_ADMISSION)
            cur.execute('ROLLBACK TO SAVEPOINT denied')
    old.rollback()
    with admin.cursor() as cur:
        cur.execute('BEGIN')
        try:
            cur.execute('UPDATE source_scan_role_scopes SET active=false WHERE role_name=%s', (f.OLD,))
            case.assertEqual(cur.rowcount, 1)
            f._role(cur, f.ROTATED, f.A)
            cur.execute('COMMIT')
        except BaseException:
            cur.execute('ROLLBACK')
            raise
    f._scope(successor)
    with successor.cursor() as cur:
        cur.execute("SET LOCAL statement_timeout='3s'; SET LOCAL lock_timeout='2s'")
        for op in ('batch', 'item', 'seal'): call(cur, op, f.A, NEXT_JOB, NEXT_ADMISSION)
    successor.commit()
    f._scope(old)
    with old.cursor() as cur:
        for op in ('batch', 'item', 'seal'):
            cur.execute('SAVEPOINT denied')
            with case.assertRaises(psycopg2.errors.InsufficientPrivilege): call(cur, op, f.A, NEXT_JOB, NEXT_ADMISSION)
            cur.execute('ROLLBACK TO SAVEPOINT denied')
    old.rollback()
