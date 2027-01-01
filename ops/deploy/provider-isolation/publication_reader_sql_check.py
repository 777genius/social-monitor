"""Test candidate publication reads against source-scoped scan job RLS."""
from pathlib import Path
import psycopg2
import cursor_generation_sql_check as f

DATABASE = 'test_publication_reader_source_scope'
PUBLISHER = 'social_monitor_reader_summary_publication_owner'
READER = 'source_publication_test_reader'
DISPATCH = 'source_test_scan_scheduler'
FOREIGN_TENANT = '30000000-0000-4000-8000-000000000021'
FOREIGN_WORKSPACE = '30000000-0000-4000-8000-000000000022'
FOREIGN_JOB = '30000000-0000-4000-8000-000000000023'
FOREIGN_POLICY = '30000000-0000-4000-8000-000000000024'
POLICY_A = '30000000-0000-4000-8000-000000000025'
POLICY_B = '30000000-0000-4000-8000-000000000026'


def check_publication_reader(case):
    bootstrap = case.connect(case.user, 'postgres')
    bootstrap.autocommit = True
    admin = reader = worker = scheduler = None
    roles = []
    created = False
    try:
        with bootstrap.cursor() as cur:
            for role in (f.OWNER, f.SYSTEM, f.OLD, f.ROTATED, f.NEW, f.OTHER, PUBLISHER, READER, DISPATCH):
                cur.execute('SELECT 1 FROM pg_roles WHERE rolname=%s', (role,))
                if cur.fetchone() is not None: raise RuntimeError('synthetic publication role unexpectedly exists')
            for role in (f.OWNER, f.SYSTEM, f.OLD, f.ROTATED, f.NEW, f.OTHER, PUBLISHER, READER, DISPATCH):
                options = 'NOLOGIN' if role in (f.OWNER, f.SYSTEM, PUBLISHER) else ('LOGIN INHERIT NOBYPASSRLS' if role == DISPATCH else 'LOGIN NOINHERIT NOBYPASSRLS')
                cur.execute(f'CREATE ROLE {role} ' + options)
                roles.append(role)
            cur.execute(f'GRANT {f.SYSTEM} TO {DISPATCH}')
            cur.execute(f'CREATE DATABASE {DATABASE}')
            created = True
        admin = case.connect(case.user, DATABASE)
        admin.autocommit = True
        f._schema(admin)
        _setup(admin)
        reader = case.connect(READER, DATABASE)
        worker = case.connect(f.OLD, DATABASE)
        scheduler = case.connect(DISPATCH, DATABASE)
        _run(case, admin, reader, worker, scheduler)
    finally:
        failures = []
        for connection in (reader, worker, scheduler, admin):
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
            raise RuntimeError('publication reader cleanup unproven') from failures[0]


def _setup(admin):
    migration = (Path(__file__).resolve().parents[3] / 'prisma/migrations/20261228120000_scan_source_admission/migration.sql').read_text()
    start = migration.index('ALTER TABLE "scan_policies" ENABLE ROW LEVEL SECURITY;')
    end = migration.index('-- Candidate memory belongs to the binding.', start)
    with admin.cursor() as cur:
        cur.execute('CREATE TABLE scan_policies(id uuid PRIMARY KEY,tenant_id uuid NOT NULL,workspace_id uuid NOT NULL,source_binding_id uuid NOT NULL); '
                    'CREATE TABLE scan_jobs(id uuid PRIMARY KEY,tenant_id uuid NOT NULL,workspace_id uuid NOT NULL,source_binding_id uuid NOT NULL,scan_policy_id uuid NOT NULL)')
        for table in ('scan_policies', 'scan_jobs'): cur.execute(f'ALTER TABLE {table} OWNER TO {f.OWNER}')
        cur.execute(f'SET ROLE {f.OWNER}')
        cur.execute(migration[start:end])
        for table in ('scan_policies', 'scan_jobs'):
            cur.execute(f'CREATE POLICY tenant_isolation ON {table} USING (public.social_monitor_rls_workspace_match(tenant_id,workspace_id)) WITH CHECK (public.social_monitor_rls_workspace_match(tenant_id,workspace_id))')
        cur.execute('RESET ROLE')
        for binding, job, policy in ((f.A, f.JOB_A, POLICY_A), (f.B, f.JOB_B, POLICY_B)):
            cur.execute('INSERT INTO scan_policies VALUES (%s,%s,%s,%s)', (policy, f.TENANT, f.WORKSPACE, binding))
            cur.execute('INSERT INTO scan_jobs VALUES (%s,%s,%s,%s,%s)', (job, f.TENANT, f.WORKSPACE, binding, policy))
        cur.execute('INSERT INTO scan_policies VALUES (%s,%s,%s,%s)', (FOREIGN_POLICY, FOREIGN_TENANT, FOREIGN_WORKSPACE, f.A))
        cur.execute('INSERT INTO scan_jobs VALUES (%s,%s,%s,%s,%s)', (FOREIGN_JOB, FOREIGN_TENANT, FOREIGN_WORKSPACE, f.A, FOREIGN_POLICY))
        cur.execute(f'GRANT USAGE,CREATE ON SCHEMA public TO {PUBLISHER}; GRANT USAGE ON SCHEMA public TO {READER}')
        cur.execute(f'GRANT SELECT,UPDATE(id),DELETE ON scan_jobs TO {PUBLISHER}')
        cur.execute(f'GRANT SELECT,UPDATE(id) ON scan_policies TO {f.OLD}; GRANT SELECT,UPDATE ON scan_jobs TO {f.OLD}')
        cur.execute(f'GRANT SELECT,INSERT,UPDATE,DELETE ON scan_policies,scan_jobs TO {f.SYSTEM}')
        cur.execute(f'GRANT UPDATE(id) ON source_scan_admissions TO {f.OLD}')
        cur.execute(f'GRANT EXECUTE ON FUNCTION public.source_active_admission_matches(uuid,uuid,uuid,uuid),public.source_scan_job_policy_matches(uuid,uuid,uuid,uuid) TO {f.OLD}')
        cur.execute(f'SET ROLE {PUBLISHER}')
        cur.execute("CREATE FUNCTION public.test_publication_jobs() RETURNS TABLE(id uuid) LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$ SELECT id FROM public.scan_jobs ORDER BY id $$")
        cur.execute("CREATE FUNCTION public.test_publication_delete() RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$ DECLARE n bigint; BEGIN DELETE FROM public.scan_jobs; GET DIAGNOSTICS n=ROW_COUNT; RETURN n; END $$")
        cur.execute("CREATE FUNCTION public.test_publication_update() RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$ DECLARE n bigint; BEGIN UPDATE public.scan_jobs SET id=id; GET DIAGNOSTICS n=ROW_COUNT; RETURN n; END $$")
        cur.execute("CREATE FUNCTION public.test_publication_lock() RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$ BEGIN PERFORM 1 FROM public.scan_jobs FOR SHARE; END $$")
        cur.execute("CREATE FUNCTION public.test_publication_policy_probe(t uuid,w uuid,b uuid,p uuid) RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$ SELECT public.source_scan_job_policy_matches(t,w,b,p) $$")
        cur.execute("CREATE FUNCTION public.test_publication_admission_probe(t uuid,w uuid,b uuid,j uuid) RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$ SELECT public.source_active_admission_matches(t,w,b,j) $$")
        cur.execute('RESET ROLE')
        cur.execute(f'GRANT EXECUTE ON FUNCTION public.test_publication_jobs(), public.test_publication_delete(), public.test_publication_update(), public.test_publication_lock(), public.test_publication_policy_probe(uuid,uuid,uuid,uuid), public.test_publication_admission_probe(uuid,uuid,uuid,uuid) TO {READER}')


def _scope(cur, tenant, workspace, system='false'):
    cur.execute("SELECT set_config('social_monitor.tenant_id',%s,true),set_config('social_monitor.workspace_id',%s,true),set_config('social_monitor.system_access',%s,true)", (tenant, workspace, system))


def _run(case, admin, reader, worker, scheduler):
    for isolation in ('READ COMMITTED', 'REPEATABLE READ'):
        worker.set_session(isolation_level=isolation)
        f._scope(worker)
        with worker.cursor() as cur:
            cur.execute('SELECT id::text FROM scan_jobs ORDER BY id')
            case.assertEqual(cur.fetchall(), [(f.JOB_A,)])
            cur.execute('SAVEPOINT wrong_policy')
            with case.assertRaises(psycopg2.errors.InsufficientPrivilege):
                cur.execute('UPDATE scan_jobs SET scan_policy_id=%s WHERE id=%s', (POLICY_B, f.JOB_A))
            cur.execute('ROLLBACK TO SAVEPOINT wrong_policy')
        with admin.cursor() as cur:
            cur.execute("SET lock_timeout='250ms'")
            try:
                with case.assertRaises(psycopg2.errors.LockNotAvailable):
                    cur.execute('UPDATE scan_policies SET source_binding_id=source_binding_id WHERE id=%s', (POLICY_A,))
                cur.execute('UPDATE scan_policies SET source_binding_id=source_binding_id WHERE id=%s', (POLICY_B,))
                case.assertEqual(cur.rowcount, 1)
            finally: cur.execute('RESET lock_timeout')
        worker.rollback()
    worker.set_session(isolation_level='READ COMMITTED')
    with admin.cursor() as cur:
        cur.execute('DELETE FROM source_scan_admissions WHERE id=%s', (f.ADMISSION_A,))
        cur.execute("SELECT has_table_privilege(%s,'scan_policies','SELECT')", (PUBLISHER,))
        case.assertEqual(cur.fetchone(), (False,))
        cur.execute("SELECT has_function_privilege('public','public.source_scan_job_policy_matches(uuid,uuid,uuid,uuid)','EXECUTE')")
        case.assertEqual(cur.fetchone(), (False,))
    f._scope(worker)
    with worker.cursor() as cur:
        cur.execute("SELECT set_config('social_monitor.system_access','true',true)")
        cur.execute('SELECT id FROM scan_jobs')
        case.assertEqual(cur.fetchall(), [])
        cur.execute('SELECT id FROM scan_policies')
        case.assertEqual(cur.fetchall(), [])
    worker.rollback()
    with scheduler.cursor() as cur:
        _scope(cur, f.TENANT, f.WORKSPACE)
        cur.execute('SELECT id::text FROM scan_jobs ORDER BY id')
        case.assertEqual(cur.fetchall(), sorted([(f.JOB_A,), (f.JOB_B,)]))
        cur.execute('SELECT id::text FROM scan_policies ORDER BY id')
        case.assertEqual(cur.fetchall(), sorted([(POLICY_A,), (POLICY_B,)]))
        cur.execute('INSERT INTO scan_jobs VALUES (%s,%s,%s,%s,%s)',
                    ('30000000-0000-4000-8000-000000000027', f.TENANT, f.WORKSPACE, f.A, POLICY_A))
        _scope(cur, f.TENANT, FOREIGN_WORKSPACE)
        cur.execute('SELECT id FROM scan_jobs'); case.assertEqual(cur.fetchall(), [])
        _scope(cur, f.TENANT, FOREIGN_WORKSPACE, 'true')
        cur.execute('SELECT count(*) FROM scan_jobs'); case.assertEqual(cur.fetchone(), (4,))
    scheduler.rollback()
    with reader.cursor() as cur:
        _scope(cur, f.TENANT, f.WORKSPACE)
        cur.execute('SAVEPOINT denied_role')
        with case.assertRaises(psycopg2.errors.InsufficientPrivilege): cur.execute(f'SET LOCAL ROLE {PUBLISHER}')
        cur.execute('ROLLBACK TO SAVEPOINT denied_role')
        cur.execute('SELECT id::text FROM public.test_publication_jobs()')
        case.assertEqual(cur.fetchall(), sorted([(f.JOB_A,), (f.JOB_B,)]))
        cur.execute('SELECT public.test_publication_lock()')
        cur.execute('SELECT public.test_publication_delete()')
        case.assertEqual(cur.fetchone(), (0,))
        cur.execute('SAVEPOINT denied_update')
        with case.assertRaises(psycopg2.errors.InsufficientPrivilege): cur.execute('SELECT public.test_publication_update()')
        cur.execute('ROLLBACK TO SAVEPOINT denied_update')
        for function, args in (('test_publication_policy_probe', (f.TENANT, f.WORKSPACE, f.A, POLICY_A)),
                               ('test_publication_admission_probe', (f.TENANT, f.WORKSPACE, f.A, f.JOB_A))):
            cur.execute('SAVEPOINT denied_probe')
            with case.assertRaises(psycopg2.errors.InsufficientPrivilege):
                cur.execute(f'SELECT public.{function}(%s,%s,%s,%s)', args)
            cur.execute('ROLLBACK TO SAVEPOINT denied_probe')
        cur.execute('SAVEPOINT direct_read')
        with case.assertRaises(psycopg2.errors.InsufficientPrivilege): cur.execute('SELECT id FROM scan_jobs')
        cur.execute('ROLLBACK TO SAVEPOINT direct_read')
    reader.rollback()
    for tenant, workspace, system in ((f.TENANT, FOREIGN_WORKSPACE, 'false'), (FOREIGN_TENANT, f.WORKSPACE, 'false'), (f.TENANT, f.WORKSPACE, 'true'), ('', f.WORKSPACE, 'false')):
        with reader.cursor() as cur:
            _scope(cur, tenant, workspace, system)
            cur.execute('SELECT id FROM public.test_publication_jobs()')
            case.assertEqual(cur.fetchall(), [])
        reader.rollback()
    # Even if a future grant accidentally gives the definer both underlying
    # table privileges and a session with a valid source admission, its
    # publication branch must still never write or delete scan jobs.
    with admin.cursor() as cur:
        cur.execute('UPDATE source_scan_role_scopes SET active=false WHERE role_name=%s', (f.OLD,))
        f._role(cur, READER, f.A)
        cur.execute("INSERT INTO source_scan_admissions(id,tenant_id,workspace_id,source_binding_id,provider_key,scan_job_id,acquired_at) VALUES (%s,%s,%s,%s,'fake-source',%s,now())", (f.ADMISSION_A, f.TENANT, f.WORKSPACE, f.A, f.JOB_A))
        cur.execute(f'GRANT SELECT,UPDATE(id) ON source_scan_admissions,scan_policies TO {PUBLISHER}')
        cur.execute(f'GRANT EXECUTE ON FUNCTION public.source_scan_scope_matches(uuid,uuid,uuid,text) TO {PUBLISHER}')
    with reader.cursor() as cur:
        _scope(cur, f.TENANT, f.WORKSPACE)
        cur.execute('SAVEPOINT denied_with_admission')
        with case.assertRaises(psycopg2.errors.InsufficientPrivilege): cur.execute('SELECT public.test_publication_update()')
        cur.execute('ROLLBACK TO SAVEPOINT denied_with_admission')
        cur.execute('SELECT public.test_publication_delete()')
        case.assertEqual(cur.fetchone(), (0,))
    reader.rollback()
