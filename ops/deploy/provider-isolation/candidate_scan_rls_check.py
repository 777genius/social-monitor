"""Apply the candidate migration and race synthetic source roles in a private cluster."""
import os
from pathlib import Path
import threading
import time
from urllib.parse import quote

import psycopg2
from candidate_cursor_generation_check import check_cursor_generations


def check_candidate_scan_rls(case):
    case.termination.check()
    database = 'test_candidate_source_admission'
    bootstrap = case.connect(case.user, 'postgres')
    bootstrap.autocommit = True
    try:
        with bootstrap.cursor() as cur:
            cur.execute('CREATE DATABASE test_candidate_source_admission')
    finally:
        bootstrap.close()
    node = os.environ['SOURCE_FENCE_PRISMA_NODE']
    repo = Path(__file__).resolve().parents[3]
    env = dict(os.environ, DATABASE_URL=f'postgresql://{quote(case.user)}@127.0.0.1:{case.port}/{database}')
    case.run_prisma(node, env)
    case.termination.check()
    admin = case.connect(case.user, database)
    admin.autocommit = True
    a = b = revoker = None
    try:
        with admin.cursor() as cur:
            cur.execute("SELECT current_setting('data_directory'),current_database(),current_setting('server_version_num')::int")
            data, actual_database, version = cur.fetchone()
            case.assertEqual(Path(data).resolve(), case.data.resolve())
            case.assertEqual(actual_database, database)
            case.assertGreaterEqual(version, 170000)
            cur.execute('DROP INDEX cursor_checkpoints_generation_key; '
                        'ALTER TABLE cursor_checkpoints DROP COLUMN provider_key, DROP COLUMN binding_epoch, '
                        'DROP COLUMN catalog_epoch, DROP COLUMN profile_epoch; '
                        'CREATE UNIQUE INDEX cursor_checkpoints_tenant_id_source_binding_id_key '
                        'ON cursor_checkpoints(tenant_id,source_binding_id)')
            cur.execute('ALTER TABLE source_bindings DROP COLUMN source_authority_epoch; '
                        'ALTER TABLE source_catalog_entries DROP COLUMN source_authority_epoch; '
                        'ALTER TABLE capability_profiles DROP COLUMN source_authority_epoch; ALTER TABLE scan_jobs DROP COLUMN source_attempt_epoch')
            cur.execute('DROP TABLE source_scan_admissions,source_scan_role_scopes,source_observation_inbox,'
                        'source_observation_batches,source_observation_projections')
            # Roles are cluster-wide. This case owns its system capability and
            # must not rely on a role leaked by a preceding test.
            cur.execute('CREATE ROLE social_monitor_tenant_system_runtime NOLOGIN')
            cur.execute('CREATE ROLE social_monitor_public_schema_owner NOLOGIN')
            cur.execute('CREATE ROLE social_monitor_reader_summary_publication_owner NOLOGIN')
            cur.execute('GRANT USAGE,CREATE ON SCHEMA public TO social_monitor_public_schema_owner')
            cur.execute('ALTER TABLE scan_leases OWNER TO social_monitor_public_schema_owner')
            tenant_sql = (repo / 'prisma/migrations/20260723153000_tenant_row_level_security/migration.sql').read_text()
            cur.execute(tenant_sql[tenant_sql.index('CREATE OR REPLACE FUNCTION public.social_monitor_rls_system_access()'):
                                   tenant_sql.index('DO $tenant_root_rls$')])
            for table in ('cursor_checkpoints', 'scan_leases', 'scan_attempts', 'scan_failure_queue_entries', 'source_candidate_memory',
                          'source_bindings', 'scan_policies', 'scan_jobs', 'outbox_events', 'source_items', 'feed_items'):
                cur.execute(f'ALTER TABLE {table} OWNER TO social_monitor_public_schema_owner; '
                            f'ALTER TABLE {table} ENABLE ROW LEVEL SECURITY; CREATE POLICY tenant_isolation ON {table} '
                            'USING (public.social_monitor_rls_workspace_match(tenant_id,workspace_id)) '
                            'WITH CHECK (public.social_monitor_rls_workspace_match(tenant_id,workspace_id))')
            cur.execute('ALTER TABLE source_catalog_entries OWNER TO social_monitor_public_schema_owner; '
                        'ALTER TABLE capability_profiles OWNER TO social_monitor_public_schema_owner')
            cur.execute((repo / 'prisma/migrations/20261228120000_scan_source_admission/migration.sql').read_text())
            _seed(cur)
        a = case.connect('source_admission_test_a', database)
        b = case.connect('source_admission_test_b', database)
        revoker = case.connect(case.user, database)
        revoker.autocommit = True
        # Test the policy lock before any scan_jobs access can acquire it.
        _scope(a)
        with a.cursor() as cur:
            cur.execute('UPDATE scan_policies SET freshness_seconds=freshness_seconds WHERE id=%s RETURNING id::text', (POLICY_A,))
            case.assertEqual(cur.fetchall(), [(POLICY_A,)])
        _race_revocation(case, admin, a, b, revoker, 'policy')
        case.termination.check()
        _scope(a)
        with a.cursor() as cur:
            cur.execute('SELECT id FROM scan_policies WHERE id=%s', (POLICY_A,))
            case.assertEqual(cur.fetchall(), [])
        a.rollback()
        with admin.cursor() as cur:
            cur.execute("INSERT INTO source_scan_admissions(id,tenant_id,workspace_id,source_binding_id,provider_key,scan_job_id,acquired_at) VALUES (%s,%s,%s,%s,'fake-source',%s,now())", (ADMISSION_A, TENANT, WORKSPACE, BINDING_A, JOB_A))
        _scope(a)
        with a.cursor() as cur:
            # This write itself, not a preceding read, must retain admission.
            cur.execute("UPDATE scan_jobs SET failure_reason='synthetic' WHERE id=%s RETURNING id::text", (JOB_A,))
            case.assertEqual(cur.fetchall(), [(JOB_A,)])
            cur.execute('SELECT id FROM scan_jobs WHERE id=%s', (JOB_B,))
            case.assertEqual(cur.fetchall(), [])
            cur.execute('SAVEPOINT wrong_policy')
            with case.assertRaises(psycopg2.errors.InsufficientPrivilege):
                cur.execute('UPDATE scan_jobs SET scan_policy_id=%s WHERE id=%s', (POLICY_B, JOB_A))
            cur.execute('ROLLBACK TO SAVEPOINT wrong_policy')
        _race_revocation(case, admin, a, b, revoker, 'job')
        case.termination.check()
        _scope(a)
        with a.cursor() as cur:
            cur.execute('SELECT id FROM scan_jobs WHERE id=%s', (JOB_A,))
            case.assertEqual(cur.fetchall(), [])
            cur.execute("UPDATE scan_jobs SET failure_reason='late' WHERE id=%s", (JOB_A,))
            case.assertEqual(cur.rowcount, 0)
            cur.execute('SELECT id FROM scan_policies WHERE id=%s', (POLICY_A,))
            case.assertEqual(cur.fetchall(), [])
        a.rollback()
        # A raw lease INSERT must hold its admission until commit; B can
        # concurrently insert its own lease without waiting for A.
        with admin.cursor() as cur:
            cur.execute("INSERT INTO source_scan_admissions(id,tenant_id,workspace_id,source_binding_id,provider_key,scan_job_id,acquired_at) VALUES (%s,%s,%s,%s,'fake-source',%s,now())", (ADMISSION_A, TENANT, WORKSPACE, BINDING_A, JOB_A))
        _scope(a)
        with a.cursor() as cur:
            _insert_lease(cur, LEASE_A, JOB_A)
        _race_revocation(case, admin, a, b, revoker, 'lease')
        case.termination.check()
        _scope(a)
        with a.cursor() as cur:
            cur.execute("UPDATE scan_leases SET worker_id='late' WHERE id=%s", (LEASE_A,))
            case.assertEqual(cur.rowcount, 0)
            cur.execute('SAVEPOINT stale_lease_insert')
            with case.assertRaises(psycopg2.errors.InsufficientPrivilege):
                _insert_lease(cur, LEASE_STALE, JOB_A)
            cur.execute('ROLLBACK TO SAVEPOINT stale_lease_insert')
        a.rollback()
        with admin.cursor() as cur:
            cur.execute('DELETE FROM scan_leases WHERE id IN (%s,%s)', (LEASE_A, LEASE_B))
            case.assertEqual(cur.rowcount, 2)
        for kind in ('attempt', 'failure'):
            with admin.cursor() as cur:
                cur.execute("INSERT INTO source_scan_admissions(id,tenant_id,workspace_id,source_binding_id,provider_key,scan_job_id,acquired_at) VALUES (%s,%s,%s,%s,'fake-source',%s,now())", (ADMISSION_A, TENANT, WORKSPACE, BINDING_A, JOB_A))
            _scope(a)
            with a.cursor() as cur:
                if kind == 'attempt':
                    _insert_attempt(cur, BINDING_A, JOB_A)
                else:
                    cur.execute('SAVEPOINT forged_provider')
                    with case.assertRaises(psycopg2.errors.InsufficientPrivilege):
                        _insert_failure(cur, FAILURE_FORGED, BINDING_A, POLICY_A, JOB_A, 'other-source')
                    cur.execute('ROLLBACK TO SAVEPOINT forged_provider')
                    _insert_failure(cur, FAILURE_A, BINDING_A, POLICY_A, JOB_A, 'fake-source')
            _race_revocation(case, admin, a, b, revoker, kind)
            case.termination.check()
            _scope(a)
            with a.cursor() as cur:
                if kind == 'attempt':
                    cur.execute("UPDATE scan_attempts SET failure_reason='late' WHERE scan_job_id=%s", (JOB_A,))
                else:
                    cur.execute("UPDATE scan_failure_queue_entries SET failure_reason='late' WHERE id=%s", (FAILURE_A,))
                case.assertEqual(cur.rowcount, 0)
                cur.execute('SAVEPOINT stale_insert')
                with case.assertRaises(psycopg2.errors.InsufficientPrivilege):
                    if kind == 'attempt': _insert_attempt(cur, BINDING_A, JOB_A)
                    else: _insert_failure(cur, FAILURE_FORGED, BINDING_A, POLICY_A, JOB_A, 'fake-source')
                cur.execute('ROLLBACK TO SAVEPOINT stale_insert')
            a.rollback()
        # Candidate memory uses binding admission without a job column. Prove
        # its own INSERT retains that admission, including provider matching.
        with admin.cursor() as cur:
            cur.execute("INSERT INTO source_scan_admissions(id,tenant_id,workspace_id,source_binding_id,provider_key,scan_job_id,acquired_at) VALUES (%s,%s,%s,%s,'fake-source',%s,now())", (ADMISSION_A, TENANT, WORKSPACE, BINDING_A, JOB_A))
        _scope(a)
        with a.cursor() as cur:
            cur.execute('SAVEPOINT forged_candidate_provider')
            with case.assertRaises(psycopg2.errors.InsufficientPrivilege):
                _insert_candidate(cur, CANDIDATE_FORGED, BINDING_A, 'other-source')
            cur.execute('ROLLBACK TO SAVEPOINT forged_candidate_provider')
            _insert_candidate(cur, CANDIDATE_A, BINDING_A, 'fake-source')
        _race_revocation(case, admin, a, b, revoker, 'candidate_memory')
        case.termination.check()
        _scope(a)
        with a.cursor() as cur:
            cur.execute("UPDATE source_candidate_memory SET reason_code='late' WHERE id=%s", (CANDIDATE_A,))
            case.assertEqual(cur.rowcount, 0)
            cur.execute('SAVEPOINT stale_candidate_insert')
            with case.assertRaises(psycopg2.errors.InsufficientPrivilege):
                _insert_candidate(cur, CANDIDATE_FORGED, BINDING_A, 'fake-source')
            cur.execute('ROLLBACK TO SAVEPOINT stale_candidate_insert')
        a.rollback()
        check_cursor_generations(case, admin, b, database, _scope,
                                 (TENANT, WORKSPACE, BINDING_A, BINDING_B, JOB_A, JOB_B, ADMISSION_B))
    finally:
        failures = []
        for connection in (a, b):
            if connection is not None:
                try: connection.rollback()
                except BaseException as error: failures.append(error)
        for connection in (a, b, revoker, admin):
            if connection is not None:
                if connection is revoker and type(case).custody.unproven:
                    continue  # An unclosed revoker may still own this connection.
                try: connection.close()
                except BaseException as error: failures.append(error)
        if failures:
            type(case).custody.unproven = True
            raise RuntimeError('synthetic connection cleanup unproven') from failures[0]


TENANT = '10000000-0000-4000-8000-000000000001'
WORKSPACE = '10000000-0000-4000-8000-000000000002'
BINDING_A = '10000000-0000-4000-8000-000000000003'
BINDING_B = '10000000-0000-4000-8000-000000000004'
INTEREST = '10000000-0000-4000-8000-000000000005'
CATALOG = '10000000-0000-4000-8000-000000000006'
POLICY_A = '10000000-0000-4000-8000-000000000007'
POLICY_B = '10000000-0000-4000-8000-000000000008'
JOB_A = '10000000-0000-4000-8000-000000000009'
JOB_B = '10000000-0000-4000-8000-000000000010'
ADMISSION_A = '10000000-0000-4000-8000-000000000011'
ADMISSION_B = '10000000-0000-4000-8000-000000000012'
PROFILE = '10000000-0000-4000-8000-000000000013'
FAILURE_A = '10000000-0000-4000-8000-000000000014'
FAILURE_B = '10000000-0000-4000-8000-000000000015'
FAILURE_FORGED = '10000000-0000-4000-8000-000000000016'
LEASE_A = '10000000-0000-4000-8000-000000000017'
LEASE_B = '10000000-0000-4000-8000-000000000018'
LEASE_STALE = '10000000-0000-4000-8000-000000000019'
CANDIDATE_A = '10000000-0000-4000-8000-000000000020'
CANDIDATE_B = '10000000-0000-4000-8000-000000000021'
CANDIDATE_FORGED = '10000000-0000-4000-8000-000000000022'


def _scope(connection):
    with connection.cursor() as cur:
        cur.execute("SELECT set_config('social_monitor.tenant_id',%s,true),set_config('social_monitor.workspace_id',%s,true)",
                    (TENANT, WORKSPACE))


def _race_revocation(case, admin, a, b, revoker, kind):
    finished = threading.Event()
    errors = []
    def revoke():
        try:
            with revoker.cursor() as cur:
                cur.execute('DELETE FROM source_scan_admissions WHERE id=%s', (ADMISSION_A,))
                if cur.rowcount != 1:
                    raise RuntimeError('synthetic admission was not removed')
        except BaseException as error:
            errors.append(error)
        finally:
            finished.set()
    thread = threading.Thread(target=revoke, daemon=True)
    thread.start()
    try:
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            with admin.cursor() as cur:
                cur.execute("SELECT wait_event_type='Lock' FROM pg_stat_activity WHERE pid=%s", (revoker.get_backend_pid(),))
                row = cur.fetchone()
            if row and row[0]:
                break
            time.sleep(0.02)
        else:
            raise AssertionError(f'synthetic {kind} revocation did not wait for the admission lock')
        _scope(b)
        with b.cursor() as cur:
            cur.execute("SET LOCAL statement_timeout='3s'")
            if kind == 'policy':
                cur.execute('UPDATE scan_policies SET freshness_seconds=freshness_seconds WHERE id=%s RETURNING id::text', (POLICY_B,))
                case.assertEqual(cur.fetchall(), [(POLICY_B,)])
            elif kind == 'job':
                cur.execute("UPDATE scan_jobs SET failure_reason='synthetic' WHERE id=%s RETURNING id::text", (JOB_B,))
                case.assertEqual(cur.fetchall(), [(JOB_B,)])
            elif kind == 'attempt':
                _insert_attempt(cur, BINDING_B, JOB_B)
            elif kind == 'failure':
                _insert_failure(cur, FAILURE_B, BINDING_B, POLICY_B, JOB_B, 'fake-source')
            elif kind == 'lease':
                _insert_lease(cur, LEASE_B, JOB_B)
            elif kind == 'candidate_memory':
                _insert_candidate(cur, CANDIDATE_B, BINDING_B, 'fake-source')
            else:
                raise AssertionError('Unknown synthetic revocation phase')
        b.commit()
        case.assertFalse(finished.is_set(), 'revocation completed while A retained admission')
        a.commit()
        case.assertTrue(finished.wait(5))
        case.assertEqual(errors, [])
    finally:
        try:
            try: a.rollback()
            finally: b.rollback()
            if thread.is_alive():
                revoker.cancel()
            thread.join(timeout=5)
            if thread.is_alive():
                raise RuntimeError('synthetic revoker did not close')
        except BaseException:
            type(case).custody.unproven = True
            raise


def _insert_lease(cur, lease, job):
    cur.execute("INSERT INTO scan_leases(id,tenant_id,workspace_id,scan_job_id,worker_id,fencing_token,leased_at,expires_at) VALUES (%s,%s,%s,%s,'synthetic','synthetic',now(),now()+interval '1 hour') RETURNING id::text",
                (lease, TENANT, WORKSPACE, job))
    if cur.fetchall() != [(lease,)]: raise AssertionError('Synthetic scan lease was not inserted')


def _insert_attempt(cur, binding, job):
    cur.execute("INSERT INTO scan_attempts(scan_job_id,tenant_id,workspace_id,source_binding_id,status,started_at,updated_at) VALUES (%s,%s,%s,%s,'RUNNING',now(),now()) RETURNING scan_job_id::text",
                (job, TENANT, WORKSPACE, binding))
    if cur.fetchall() != [(job,)]: raise AssertionError('Synthetic scan attempt was not inserted')


def _insert_failure(cur, entry, binding, policy, job, provider):
    cur.execute("INSERT INTO scan_failure_queue_entries(id,tenant_id,workspace_id,scan_job_id,interest_id,source_binding_id,scan_policy_id,provider_key,source_query,correlation_id,causation_id,attempt_number,retry_budget,failure_reason,status) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,'{}','synthetic','synthetic',1,0,'synthetic','DEAD_LETTERED') RETURNING id::text",
                (entry, TENANT, WORKSPACE, job, INTEREST, binding, policy, provider))
    if cur.fetchall() != [(entry,)]: raise AssertionError('Synthetic scan failure was not inserted')


def _insert_candidate(cur, entry, binding, provider):
    cur.execute("INSERT INTO source_candidate_memory(id,tenant_id,workspace_id,interest_id,source_binding_id,provider_key,provider_item_id,scope_fingerprint,fingerprint,policy_version,decision,reason_code,expires_at,first_seen_at,last_seen_at,updated_at) VALUES (%s,%s,%s,%s,%s,%s,%s,'fixture','fixture','fixture','processed','already_processed',now()+interval '1 hour',now(),now(),now()) RETURNING id::text",
                (entry, TENANT, WORKSPACE, INTEREST, binding, provider, entry))
    if cur.fetchall() != [(entry,)]: raise AssertionError('Synthetic candidate memory was not inserted')


def _seed(cur):
    cur.execute("INSERT INTO tenants(id,slug,name,updated_at) VALUES (%s,'synthetic','Synthetic',now())", (TENANT,))
    cur.execute("INSERT INTO workspaces(id,tenant_id,slug,name,updated_at) VALUES (%s,%s,'synthetic','Synthetic',now())", (WORKSPACE, TENANT))
    cur.execute("INSERT INTO interests(id,tenant_id,workspace_id,name,query,updated_at) VALUES (%s,%s,%s,'Synthetic','synthetic',now())", (INTEREST, TENANT, WORKSPACE))
    cur.execute("INSERT INTO source_catalog_entries(id,provider_key,display_name,acquisition_mode,readiness,updated_at) VALUES (%s,'fake-source','Synthetic','fixture','test',now())", (CATALOG,))
    cur.execute("INSERT INTO capability_profiles(id,source_id,version,schema_version,config) VALUES (%s,%s,1,1,'{}')", (PROFILE, CATALOG))
    for role, binding, policy, job, admission in (('source_admission_test_a', BINDING_A, POLICY_A, JOB_A, ADMISSION_A),
                                                   ('source_admission_test_b', BINDING_B, POLICY_B, JOB_B, ADMISSION_B)):
        cur.execute("INSERT INTO source_bindings(id,tenant_id,workspace_id,interest_id,source_catalog_entry_id,capability_profile_version,status,config,updated_at) VALUES (%s,%s,%s,%s,%s,1,'ENABLED','{}',now())", (binding, TENANT, WORKSPACE, INTEREST, CATALOG))
        cur.execute('INSERT INTO scan_policies(id,tenant_id,workspace_id,source_binding_id,interval_seconds,freshness_seconds,retry_budget,next_run_at,updated_at) VALUES (%s,%s,%s,%s,3600,3600,0,now(),now())', (policy, TENANT, WORKSPACE, binding))
        cur.execute("INSERT INTO scan_jobs(id,tenant_id,workspace_id,source_binding_id,scan_policy_id,status,idempotency_key,requested_at,updated_at) VALUES (%s,%s,%s,%s,%s,'ENQUEUED',%s,now(),now())", (job, TENANT, WORKSPACE, binding, policy, f'synthetic-{job}'))
        cur.execute(f'CREATE ROLE {role} LOGIN NOINHERIT NOBYPASSRLS')
        cur.execute(f'GRANT USAGE ON SCHEMA public TO {role}; GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO {role}')
        cur.execute(f'REVOKE ALL ON source_scan_role_scopes FROM {role}')
        cur.execute(f'GRANT EXECUTE ON FUNCTION public.source_scan_scope_matches(uuid,uuid,uuid,text),public.source_active_admission_matches(uuid,uuid,uuid,uuid),public.source_active_job_admission_matches(uuid,uuid,uuid),public.source_scan_job_policy_matches(uuid,uuid,uuid,uuid) TO {role}')
        cur.execute("INSERT INTO source_scan_role_scopes(role_oid,role_name,tenant_id,workspace_id,source_binding_id,provider_key) SELECT oid::bigint,rolname,%s,%s,%s,'fake-source' FROM pg_roles WHERE rolname=%s", (TENANT, WORKSPACE, binding, role))
        cur.execute('UPDATE source_scan_role_scopes SET active=true WHERE role_name=%s', (role,))
        cur.execute("INSERT INTO source_scan_admissions(id,tenant_id,workspace_id,source_binding_id,provider_key,scan_job_id,acquired_at) VALUES (%s,%s,%s,%s,'fake-source',%s,now())", (admission, TENANT, WORKSPACE, binding, job))
