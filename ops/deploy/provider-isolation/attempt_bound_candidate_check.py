"""Apply the actual candidate authority fragments and uninstalled extension to a disposable database."""
from pathlib import Path
import os
import subprocess
import threading
import time
import psycopg2

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
TENANT = '70000000-0000-4000-8000-000000000001'
WORKSPACE = '70000000-0000-4000-8000-000000000002'
A = '70000000-0000-4000-8000-000000000003'
B = '70000000-0000-4000-8000-000000000004'
C = '70000000-0000-4000-8000-000000000013'
D = '70000000-0000-4000-8000-000000000018'
OLD_ID = '70000000-0000-4000-8000-000000000005'
NEW_ID = '70000000-0000-4000-8000-000000000006'
B_ID = '70000000-0000-4000-8000-000000000007'
OLD_JOB = '70000000-0000-4000-8000-000000000008'
NEW_JOB = OLD_JOB  # A retry keeps its job ID but gets a distinct admission and login.
BAD_JOB = '70000000-0000-4000-8000-000000000009'
B_JOB = '70000000-0000-4000-8000-000000000010'
PRISMA_ID = '70000000-0000-4000-8000-000000000014'
PRISMA_JOB = '70000000-0000-4000-8000-000000000015'
ABA_JOB = '70000000-0000-4000-8000-000000000019'
ABA_ID = '70000000-0000-4000-8000-000000000020'
ROLES = ('attempt_bound_old', 'attempt_bound_new', 'attempt_bound_b', 'attempt_bound_prisma',
         'attempt_bound_wrong_job', 'attempt_bound_aba')
DATABASE = 'test_source_attempt_bound'


def _set_scope(connection):
    with connection.cursor() as cur:
        cur.execute("SELECT set_config('social_monitor.tenant_id',%s,false),set_config('social_monitor.workspace_id',%s,false)", (TENANT, WORKSPACE))
    connection.commit()


def _role_scope(cur, role, binding, admission, job):
    cur.execute('INSERT INTO source_scan_role_scopes(role_oid,role_name,tenant_id,workspace_id,source_binding_id,provider_key,'
                'attempt_admission_id,attempt_scan_job_id) SELECT oid::bigint,rolname,%s,%s,%s,\'fake-source\',%s,%s '
                'FROM pg_roles WHERE rolname=%s', (TENANT, WORKSPACE, binding, admission, job, role))
    if cur.rowcount != 1: raise RuntimeError('fixture role missing')


def _insert_admission(connection, binding, admission, job):
    with connection.cursor() as cur:
        cur.execute('INSERT INTO source_scan_admissions(id,tenant_id,workspace_id,source_binding_id,provider_key,scan_job_id,acquired_at) '
                    "VALUES (%s,%s,%s,%s,'fake-source',%s,now())", (admission, TENANT, WORKSPACE, binding, job))


def check(case):
    bootstrap = case.connect(case.user, 'postgres'); bootstrap.autocommit = True
    admin = old = new = other = stale = revoker = aba = None
    worker = None
    done = threading.Event(); errors = []
    created_roles = []; created_db = False
    try:
        with bootstrap.cursor() as cur:
            cur.execute('CREATE ROLE social_monitor_public_schema_owner NOLOGIN NOINHERIT NOBYPASSRLS')
            created_roles.append('social_monitor_public_schema_owner')
            for role in ROLES:
                cur.execute(f'CREATE ROLE {role} LOGIN NOINHERIT NOBYPASSRLS')
                created_roles.append(role)
            cur.execute(f'CREATE DATABASE {DATABASE}')
            created_db = True
        admin = case.connect(case.user, DATABASE); admin.autocommit = True
        with admin.cursor() as cur:
            cur.execute("""
              GRANT USAGE,CREATE ON SCHEMA public TO social_monitor_public_schema_owner;
              CREATE TABLE source_catalog_entries(id uuid PRIMARY KEY,provider_key text,source_authority_epoch uuid);
              CREATE TABLE capability_profiles(id uuid PRIMARY KEY,source_id uuid,version int,source_authority_epoch uuid);
              CREATE TABLE source_bindings(id uuid PRIMARY KEY,tenant_id uuid,workspace_id uuid,
                source_catalog_entry_id uuid,capability_profile_version int,status text,deleted_at timestamptz,source_authority_epoch uuid);
              CREATE TABLE scan_leases(id uuid PRIMARY KEY,tenant_id uuid,workspace_id uuid,scan_job_id uuid,
                worker_id text,fencing_token text,leased_at timestamptz,expires_at timestamptz,
                UNIQUE(tenant_id,workspace_id,scan_job_id));
              CREATE TABLE scan_jobs(id uuid PRIMARY KEY,tenant_id uuid,workspace_id uuid,source_binding_id uuid,scan_policy_id uuid,status text NOT NULL DEFAULT 'ENQUEUED');
              ALTER TABLE source_catalog_entries OWNER TO social_monitor_public_schema_owner;
              ALTER TABLE capability_profiles OWNER TO social_monitor_public_schema_owner;
              ALTER TABLE source_bindings OWNER TO social_monitor_public_schema_owner;
              ALTER TABLE scan_leases OWNER TO social_monitor_public_schema_owner;
              ALTER TABLE scan_jobs OWNER TO social_monitor_public_schema_owner;
              ALTER TABLE scan_jobs ENABLE ROW LEVEL SECURITY;
              ALTER TABLE scan_jobs FORCE ROW LEVEL SECURITY;
              CREATE POLICY fixture_owner ON scan_jobs TO social_monitor_public_schema_owner USING (true) WITH CHECK (true);
              CREATE FUNCTION public.social_monitor_rls_workspace_match(t uuid,w uuid) RETURNS boolean
                LANGUAGE sql STABLE AS $$ SELECT current_setting('social_monitor.tenant_id',true)=t::text
                  AND current_setting('social_monitor.workspace_id',true)=w::text $$;
            """)
            migration = (REPO / 'prisma/migrations/20261228120000_scan_source_admission/migration.sql').read_text()
            role_start = migration.index('CREATE TABLE "source_scan_role_scopes"')
            role_end = migration.index('-- A distinct login may consume staged data', role_start)
            admission_start = migration.index('CREATE TABLE "source_scan_admissions"')
            admission_end = migration.index('-- Source workers must not mutate', admission_start)
            cursor_start = migration.index('CREATE FUNCTION public."source_scan_cursor_admission_matches"')
            cursor_end = migration.index('ALTER TABLE "cursor_checkpoints" ENABLE', cursor_start)
            lease_start = migration.index('CREATE FUNCTION public."source_active_job_admission_matches"')
            lease_end = migration.index('-- These source-owned workflow rows', lease_start)
            cur.execute('SET ROLE social_monitor_public_schema_owner')
            cur.execute(migration[role_start:role_end])
            cur.execute(migration[admission_start:admission_end])
            cur.execute(migration[cursor_start:cursor_end])
            cur.execute(migration[lease_start:lease_end])
            cur.execute('CREATE POLICY tenant_isolation ON scan_leases USING '
                        '(public.social_monitor_rls_workspace_match(tenant_id,workspace_id)) WITH CHECK '
                        '(public.social_monitor_rls_workspace_match(tenant_id,workspace_id))')
            cur.execute('RESET ROLE')
            cur.execute((HERE / 'attempt-bound-admission-candidate.sql').read_text())
            cur.execute("""
              CREATE TABLE attempt_candidate_cursor(tenant_id uuid,workspace_id uuid,source_binding_id uuid,
                provider_key text,payload text,PRIMARY KEY(tenant_id,workspace_id,source_binding_id));
              ALTER TABLE attempt_candidate_cursor OWNER TO social_monitor_public_schema_owner;
              ALTER TABLE attempt_candidate_cursor ENABLE ROW LEVEL SECURITY;
              ALTER TABLE attempt_candidate_cursor FORCE ROW LEVEL SECURITY;
              CREATE POLICY tenant_scope ON attempt_candidate_cursor USING
                (public.social_monitor_rls_workspace_match(tenant_id,workspace_id)) WITH CHECK
                (public.social_monitor_rls_workspace_match(tenant_id,workspace_id));
              CREATE POLICY admission_scope ON attempt_candidate_cursor AS RESTRICTIVE USING
                (public.source_scan_cursor_admission_matches(tenant_id,workspace_id,source_binding_id,provider_key)) WITH CHECK
                (public.source_scan_cursor_admission_matches(tenant_id,workspace_id,source_binding_id,provider_key));
            """)
            cur.execute("INSERT INTO source_catalog_entries VALUES ('70000000-0000-4000-8000-000000000011','fake-source',gen_random_uuid())")
            cur.execute("INSERT INTO capability_profiles VALUES ('70000000-0000-4000-8000-000000000012','70000000-0000-4000-8000-000000000011',1,gen_random_uuid())")
            for binding in (A, B, C, D):
                cur.execute("INSERT INTO source_bindings VALUES (%s,%s,%s,'70000000-0000-4000-8000-000000000011',1,'ENABLED',NULL,gen_random_uuid())",
                            (binding, TENANT, WORKSPACE))
                cur.execute("INSERT INTO attempt_candidate_cursor VALUES (%s,%s,%s,'fake-source','initial')", (TENANT, WORKSPACE, binding))
            for job, binding in ((OLD_JOB, A), (B_JOB, B), (PRISMA_JOB, C), (ABA_JOB, D)):
                cur.execute('INSERT INTO scan_jobs(id,tenant_id,workspace_id,source_binding_id,scan_policy_id) VALUES (%s,%s,%s,%s,%s)',
                            (job, TENANT, WORKSPACE, binding, '70000000-0000-4000-8000-000000000017'))
            with case.assertRaises(psycopg2.errors.CheckViolation):
                _role_scope(cur, ROLES[4], B, '70000000-0000-4000-8000-000000000016', OLD_JOB)
            with case.assertRaises(psycopg2.errors.CheckViolation):
                cur.execute('UPDATE scan_jobs SET source_attempt_epoch=gen_random_uuid() WHERE id=%s', (OLD_JOB,))
            for role, binding, admission, job in ((ROLES[0], A, OLD_ID, OLD_JOB), (ROLES[1], A, NEW_ID, NEW_JOB),
                                                  (ROLES[2], B, B_ID, B_JOB), (ROLES[3], C, PRISMA_ID, PRISMA_JOB),
                                                  (ROLES[5], D, ABA_ID, ABA_JOB)):
                _role_scope(cur, role, binding, admission, job)
                cur.execute(f'GRANT USAGE ON SCHEMA public TO {role}; GRANT SELECT,INSERT,DELETE ON source_scan_admissions TO {role}; '
                            f'GRANT UPDATE(id) ON source_scan_admissions TO {role}; '
                            f'GRANT SELECT,INSERT,DELETE ON scan_leases TO {role}; '
                            f'GRANT SELECT,UPDATE ON attempt_candidate_cursor TO {role}; '
                            f'GRANT EXECUTE ON FUNCTION public.source_scan_scope_matches(uuid,uuid,uuid,text),'
                            f'public.source_attempt_scope_matches(uuid,uuid,uuid,text,uuid,uuid),'
                            f'public.source_expected_admission_id(uuid,uuid,uuid,text,uuid),'
                            f'public.source_scan_cursor_admission_matches(uuid,uuid,uuid,text),'
                            f'public.source_active_job_admission_matches(uuid,uuid,uuid) TO {role}')
            cur.execute("UPDATE source_scan_role_scopes SET active=true WHERE role_name IN ('attempt_bound_old','attempt_bound_b','attempt_bound_prisma','attempt_bound_aba')")
            cur.execute("SELECT has_function_privilege('public','public.source_expected_admission_id(uuid,uuid,uuid,text,uuid)','EXECUTE')")
            case.assertEqual(cur.fetchone(), (False,))
            with case.assertRaises(psycopg2.errors.CheckViolation):
                cur.execute("UPDATE source_scan_role_scopes SET attempt_scan_job_id=%s WHERE role_name='attempt_bound_old'", (BAD_JOB,))
            with case.assertRaises(psycopg2.errors.CheckViolation):
                cur.execute("UPDATE source_scan_role_scopes SET attempt_job_epoch=gen_random_uuid() WHERE role_name='attempt_bound_old'")
        old, new, other, stale, revoker, aba = (case.connect(role, DATABASE) for role in
                                                (ROLES[0], ROLES[1], ROLES[2], ROLES[0], case.user, ROLES[5]))
        for connection in (old, new, other, stale, aba): _set_scope(connection)
        if os.environ.get('SOURCE_FENCE_FULL_SCHEMA') == '1':
            from source_containment import run_contained
            node = os.environ['SOURCE_FENCE_PRISMA_NODE']
            env = {key: value for key, value in os.environ.items() if key in ('PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL')}
            env.update(SOURCE_ATTEMPT_FIXTURE_ROOT=str(case.root), SOURCE_ATTEMPT_FIXTURE_PORT=str(case.port),
                       SOURCE_ATTEMPT_FIXTURE_ADMIN=case.user, TS_NODE_PROJECT='tsconfig.build.json')
            run_contained([node, '--experimental-strip-types', 'ops/deploy/provider-isolation/run-contained-test.mts',
                           'attempt-prisma'], cwd=REPO, env=env, timeout=120,
                          custody=case.custody, termination=case.termination)
        # A forged job/admission cannot consume the valid one-shot claim.
        with case.assertRaises(psycopg2.errors.InsufficientPrivilege): _insert_admission(old, A, NEW_ID, BAD_JOB)
        old.rollback()
        with old.cursor() as cur:
            with case.assertRaises(psycopg2.errors.InsufficientPrivilege):
                cur.execute("SELECT source_expected_admission_id(%s,%s,%s,'fake-source',%s)", (TENANT, WORKSPACE, A, BAD_JOB))
        old.rollback()
        with old.cursor() as cur:
            with case.assertRaises(psycopg2.errors.InsufficientPrivilege): cur.execute('SELECT * FROM source_scan_attempt_claims')
        old.rollback()
        # Seed a mismatched successor row with the disposable superuser while
        # the old role remains active. This intentionally bypasses insertion
        # checks to prove the read/write policy independently fails closed.
        with admin.cursor() as cur:
            cur.execute('ALTER TABLE source_scan_admissions DISABLE TRIGGER source_admission_claim_once')
            try:
                cur.execute("INSERT INTO source_scan_admissions VALUES (%s,%s,%s,%s,'fake-source',%s,now())",
                            (NEW_ID, TENANT, WORKSPACE, A, NEW_JOB))
            finally: cur.execute('ALTER TABLE source_scan_admissions ENABLE TRIGGER source_admission_claim_once')
        with old.cursor() as cur:
            cur.execute("SELECT source_scan_scope_matches(%s,%s,%s,'fake-source')", (TENANT, WORKSPACE, A))
            case.assertEqual(cur.fetchone(), (True,))
            cur.execute('SELECT payload FROM attempt_candidate_cursor WHERE source_binding_id=%s', (A,))
            case.assertEqual(cur.fetchall(), [])
            cur.execute("UPDATE attempt_candidate_cursor SET payload='wrong-attempt' WHERE source_binding_id=%s", (A,))
            case.assertEqual(cur.rowcount, 0)
        old.rollback()
        with admin.cursor() as cur: cur.execute('DELETE FROM source_scan_admissions WHERE id=%s', (NEW_ID,))
        # A rolled-back admission must also roll back its claim; no write was
        # committed, so the same credential can safely attempt it again.
        _insert_admission(old, A, OLD_ID, OLD_JOB); old.rollback()
        with admin.cursor() as cur:
            cur.execute('SELECT count(*) FROM source_scan_attempt_claims WHERE admission_id=%s', (OLD_ID,))
            case.assertEqual(cur.fetchone(), (0,))
        _insert_admission(old, A, OLD_ID, OLD_JOB); old.commit()
        _insert_admission(other, B, B_ID, B_JOB); other.commit()
        _insert_admission(aba, D, ABA_ID, ABA_JOB); aba.commit()
        with old.cursor() as cur:
            cur.execute("SELECT source_expected_admission_id(%s,%s,%s,'fake-source',%s)", (TENANT, WORKSPACE, A, OLD_JOB))
            case.assertEqual(str(cur.fetchone()[0]), OLD_ID)
        old.commit()
        stale.set_session(isolation_level='REPEATABLE READ')
        with stale.cursor() as cur: cur.execute('SELECT txid_current_snapshot()'); cur.fetchone()
        with old.cursor() as cur:
            cur.execute("UPDATE attempt_candidate_cursor SET payload='held' WHERE source_binding_id=%s", (A,))
            case.assertEqual(cur.rowcount, 1)
        def retire():
            try:
                with revoker.cursor() as cur:
                    cur.execute("UPDATE source_scan_role_scopes SET active=false WHERE role_name='attempt_bound_old'")
                revoker.commit()
            except BaseException as error:
                errors.append(error); revoker.rollback()
            finally: done.set()
        worker = threading.Thread(target=retire, daemon=True); worker.start()
        end = time.monotonic() + 5
        while time.monotonic() < end:
            with admin.cursor() as cur:
                cur.execute("SELECT wait_event_type='Lock' FROM pg_stat_activity WHERE pid=%s", (revoker.get_backend_pid(),))
                row = cur.fetchone()
            if row and row[0]: break
            if done.is_set(): raise AssertionError('retirement did not wait')
            time.sleep(.02)
        else: raise AssertionError('retirement did not reach lock')
        with other.cursor() as cur:
            cur.execute("UPDATE attempt_candidate_cursor SET payload='independent' WHERE source_binding_id=%s", (B,))
            case.assertEqual(cur.rowcount, 1)
        other.commit(); case.assertFalse(done.is_set()); old.rollback()
        case.assertTrue(done.wait(5)); case.assertEqual(errors, [])
        # Admin removes a quiesced admission; this fixture does not model the
        # production proof that it is safe to do so.
        with admin.cursor() as cur:
            cur.execute('DELETE FROM source_scan_admissions WHERE id=%s', (OLD_ID,))
            cur.execute("UPDATE source_scan_role_scopes SET active=true WHERE role_name='attempt_bound_new'")
        _insert_admission(new, A, NEW_ID, NEW_JOB); new.commit()
        with stale.cursor() as cur:
            with case.assertRaises(psycopg2.errors.SerializationFailure):
                cur.execute("UPDATE attempt_candidate_cursor SET payload='stale' WHERE source_binding_id=%s", (A,))
        stale.rollback()
        with old.cursor() as cur:
            cur.execute('SELECT payload FROM attempt_candidate_cursor WHERE source_binding_id=%s', (A,))
            case.assertEqual(cur.fetchall(), [])
            with case.assertRaises(psycopg2.errors.InsufficientPrivilege): _insert_admission(old, A, NEW_ID, NEW_JOB)
        old.rollback()
        with new.cursor() as cur:
            cur.execute("UPDATE attempt_candidate_cursor SET payload='successor' WHERE source_binding_id=%s RETURNING payload", (A,))
            case.assertEqual(cur.fetchall(), [('successor',)])
        new.commit()
        # Deletion and recreation of the same job identity also creates a new
        # epoch; the previously active login must not regain access.
        with admin.cursor() as cur:
            cur.execute('SELECT source_attempt_epoch FROM scan_jobs WHERE id=%s', (ABA_JOB,)); old_epoch = cur.fetchone()[0]
            cur.execute('DELETE FROM scan_jobs WHERE id=%s', (ABA_JOB,))
            cur.execute('INSERT INTO scan_jobs(id,tenant_id,workspace_id,source_binding_id,scan_policy_id) VALUES (%s,%s,%s,%s,%s)',
                        (ABA_JOB, TENANT, WORKSPACE, D, '70000000-0000-4000-8000-000000000017'))
            cur.execute('SELECT source_attempt_epoch FROM scan_jobs WHERE id=%s', (ABA_JOB,))
            case.assertNotEqual(cur.fetchone()[0], old_epoch)
        with aba.cursor() as cur:
            cur.execute("UPDATE attempt_candidate_cursor SET payload='recreated-job' WHERE source_binding_id=%s", (D,))
            case.assertEqual(cur.rowcount, 0)
        aba.rollback()
        with other.cursor() as cur:
            cur.execute("UPDATE attempt_candidate_cursor SET payload='still-independent' WHERE source_binding_id=%s", (B,))
            case.assertEqual(cur.rowcount, 1)
        other.commit()
        # A job identity change must wait for an already-authorized cursor
        # transaction; it must not stall a different source in the meantime.
        # This fixture uses the schema owner for the job mutation and does
        # not establish the lock order of the production scheduler.
        done.clear(); errors.clear()
        with other.cursor() as cur:
            cur.execute("UPDATE attempt_candidate_cursor SET payload='job-change-held' WHERE source_binding_id=%s", (B,))
            case.assertEqual(cur.rowcount, 1)
        def rebind_job():
            try:
                with revoker.cursor() as cur:
                    cur.execute('UPDATE scan_jobs SET source_binding_id=%s WHERE id=%s', (A, B_JOB))
                revoker.commit()
            except BaseException as error:
                errors.append(error); revoker.rollback()
            finally: done.set()
        worker = threading.Thread(target=rebind_job, daemon=True); worker.start()
        end = time.monotonic() + 5
        while time.monotonic() < end:
            with admin.cursor() as cur:
                cur.execute("SELECT wait_event_type='Lock' FROM pg_stat_activity WHERE pid=%s", (revoker.get_backend_pid(),))
                row = cur.fetchone()
            if row and row[0]: break
            if done.is_set(): raise AssertionError('job change did not wait')
            time.sleep(.02)
        else: raise AssertionError('job change did not reach lock')
        with new.cursor() as cur:
            cur.execute("UPDATE attempt_candidate_cursor SET payload='independent-job-change' WHERE source_binding_id=%s", (A,))
            case.assertEqual(cur.rowcount, 1)
        new.commit(); case.assertFalse(done.is_set()); other.rollback()
        case.assertTrue(done.wait(5)); case.assertEqual(errors, [])
        # The committed change revokes future access even if later restored.
        with other.cursor() as cur:
            cur.execute("UPDATE attempt_candidate_cursor SET payload='wrong-job' WHERE source_binding_id=%s", (B,))
            case.assertEqual(cur.rowcount, 0)
        other.rollback()
        with admin.cursor() as cur: cur.execute('UPDATE scan_jobs SET source_binding_id=%s WHERE id=%s', (B, B_JOB))
        with other.cursor() as cur:
            cur.execute("UPDATE attempt_candidate_cursor SET payload='restored' WHERE source_binding_id=%s", (B,))
            case.assertEqual(cur.rowcount, 0)
        other.rollback()
        with new.cursor() as cur:
            cur.execute("UPDATE attempt_candidate_cursor SET payload='still-independent' WHERE source_binding_id=%s", (A,))
            case.assertEqual(cur.rowcount, 1)
        new.commit()
        with admin.cursor() as cur:
            cur.execute('DELETE FROM source_scan_admissions WHERE id=%s', (NEW_ID,))
        with case.assertRaises(psycopg2.errors.UniqueViolation): _insert_admission(new, A, NEW_ID, NEW_JOB)
        new.rollback()
    finally:
        failures = []
        for connection in (old, other, stale, aba):
            if connection is not None:
                try: connection.rollback()
                except BaseException as error: failures.append(error)
        if worker is not None and worker.is_alive():
            try: revoker.cancel(); worker.join(timeout=5)
            except BaseException as error: failures.append(error)
            if worker.is_alive(): failures.append(RuntimeError('candidate revoker did not stop'))
        for connection in (old, new, other, stale, revoker, aba, admin):
            if connection is not None and not (connection is revoker and worker is not None and worker.is_alive()):
                try: connection.close()
                except BaseException as error: failures.append(error)
        if not failures:
            try:
                with bootstrap.cursor() as cur:
                    if created_db: cur.execute(f'DROP DATABASE {DATABASE}')
                    for role in reversed(created_roles): cur.execute(f'DROP ROLE {role}')
            except BaseException as error: failures.append(error)
        bootstrap.close()
        if failures:
            type(case).custody.unproven = True
            raise RuntimeError('attempt candidate cleanup unproven') from failures[0]
