"""Race the candidate's actual raw workflow RLS against admission revocation."""
from pathlib import Path
import re
import threading
import time

import psycopg2
import cursor_generation_sql_check as fixture

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
DATABASE = 'test_workflow_admission_sql'
ENTRY_A = '50000000-0000-4000-8000-000000000011'
ENTRY_B = '50000000-0000-4000-8000-000000000012'
DISPATCH = 'source_test_retry_dispatcher'


def check_workflow_admission_sql(case):
    bootstrap = case.connect(case.user, 'postgres')
    bootstrap.autocommit = True
    admin = a = b = revoker = dispatcher = None
    roles = []
    database_created = False
    try:
        with bootstrap.cursor() as cur:
            for role in (fixture.OWNER, fixture.SYSTEM, fixture.OLD, fixture.ROTATED, fixture.NEW, fixture.OTHER, DISPATCH):
                cur.execute('SELECT 1 FROM pg_roles WHERE rolname=%s', (role,))
                if cur.fetchone() is not None: raise RuntimeError('synthetic workflow role unexpectedly exists')
            for role in (fixture.OWNER, fixture.SYSTEM, fixture.OLD, fixture.ROTATED, fixture.NEW, fixture.OTHER, DISPATCH):
                role_options = 'NOLOGIN' if role in (fixture.OWNER, fixture.SYSTEM) else ('LOGIN INHERIT NOBYPASSRLS' if role == DISPATCH else 'LOGIN NOINHERIT NOBYPASSRLS')
                cur.execute(f'CREATE ROLE {role} ' + role_options)
                roles.append(role)
            cur.execute(f'GRANT {fixture.SYSTEM} TO {DISPATCH}')
            cur.execute(f'CREATE DATABASE {DATABASE}')
            database_created = True
        admin = case.connect(case.user, DATABASE)
        admin.autocommit = True
        fixture._schema(admin)  # Exact candidate authority/admission SQL and synthetic source roles.
        _setup_workflow(admin)
        a = case.connect(fixture.OLD, DATABASE)
        b = case.connect(fixture.OTHER, DATABASE)
        dispatcher = case.connect(DISPATCH, DATABASE)
        revoker = case.connect(case.user, DATABASE)
        _assert_admission_immutable(case, a)
        _assert_dispatcher_scope(case, a, dispatcher)
        first = True
        for table, key, a_id, b_id in (('scan_attempts', 'scan_job_id', fixture.JOB_A, fixture.JOB_B),
                                      ('scan_failure_queue_entries', 'id', ENTRY_A, ENTRY_B)):
            # DELETE leaves A's row absent, so the following INSERT is a real insert.
            for operation in ('update', 'delete', 'insert'):
                if not first:
                    with admin.cursor() as cur: _admit_a(cur)
                first = False
                _race(case, admin, a, b, revoker, table, key, a_id, b_id, operation)
        _forged_provider(case, admin, a)
        # A's final race revoked its admission; dispatcher settlement remains
        # possible in the correct workspace, while source A stays fenced.
        fixture._scope(dispatcher)
        with dispatcher.cursor() as cur:
            cur.execute("SELECT set_config('social_monitor.system_access','true',true)")
            cur.execute(_claim_sql(), (2, 2, 300))
            case.assertEqual({str(row[0]) for row in cur.fetchall()}, {ENTRY_A, ENTRY_B})
            cur.execute('SELECT claim_token FROM scan_failure_queue_entries WHERE id=%s', (ENTRY_A,))
            token = cur.fetchone()[0]
            cur.execute("SELECT set_config('social_monitor.system_access','false',true)")
            delivery = (REPO / 'libs/ingestion/adapters/persistence/prisma/prisma-scan-retry-delivery.ts').read_text()
            ack = re.search(r'ack: \(\) => scoped\(async \(\) => \{.*?prisma\.\$queryRaw<readonly \{ id: string \}\[]>`(.*?)`', delivery, re.S)
            if ack is None: raise AssertionError('actual retry acknowledgement SQL not found')
            query = ack.group(1)
            for parameter in ('${record.id}', '${record.tenantId}', '${record.workspaceId}', '${params.claimToken}'):
                query = query.replace(parameter, '%s')
            if '${' in query: raise AssertionError('unexpected acknowledgement interpolation')
            cur.execute(query, (ENTRY_A, fixture.TENANT, fixture.WORKSPACE, str(token)))
            case.assertEqual([str(row[0]) for row in cur.fetchall()], [ENTRY_A])
        dispatcher.rollback()
    finally:
        failures = []
        for connection in (a, b, revoker, dispatcher, admin):
            if connection is not None:
                try: connection.close()
                except BaseException as error: failures.append(error)
        if not type(case).custody.unproven and not failures:
            try:
                with bootstrap.cursor() as cur:
                    if database_created: cur.execute(f'DROP DATABASE {DATABASE}')
                    for role in reversed(roles): cur.execute(f'DROP ROLE {role}')
            except BaseException as error: failures.append(error)
        try: bootstrap.close()
        except BaseException as error: failures.append(error)
        if failures:
            type(case).custody.unproven = True
            raise RuntimeError('workflow admission cleanup unproven') from failures[0]


def _policy(sql, table):
    start = sql.index(f'ALTER TABLE "{table}" ENABLE ROW LEVEL SECURITY;')
    policy = sql.index(f'CREATE POLICY "source_scope" ON "{table}" AS RESTRICTIVE', start)
    return sql[start:sql.index(';', policy) + 1]


def _setup_workflow(admin):
    migration = (REPO / 'prisma/migrations/20261228120000_scan_source_admission/migration.sql').read_text()
    with admin.cursor() as cur:
        cur.execute('''CREATE TABLE scan_attempts(scan_job_id uuid PRIMARY KEY,tenant_id uuid NOT NULL,workspace_id uuid NOT NULL,source_binding_id uuid NOT NULL,payload text NOT NULL);
          CREATE TABLE scan_failure_queue_entries(id uuid PRIMARY KEY,tenant_id uuid NOT NULL,workspace_id uuid NOT NULL,source_binding_id uuid NOT NULL,
          scan_job_id uuid NOT NULL,provider_key text NOT NULL,payload text NOT NULL,
          interest_id uuid,scan_policy_id uuid,source_query jsonb,correlation_id text,causation_id text,
          attempt_number integer,retry_budget integer,next_attempt_number integer,failure_reason text,
          status text NOT NULL DEFAULT 'RETRY_ENQUEUED',claim_token uuid,claimed_until timestamptz,
          created_at timestamptz NOT NULL DEFAULT clock_timestamp())''')
        for table in ('scan_attempts', 'scan_failure_queue_entries'):
            cur.execute(f'ALTER TABLE {table} OWNER TO {fixture.OWNER}')
        cur.execute(f'SET ROLE {fixture.OWNER}')
        for table in ('scan_attempts', 'scan_failure_queue_entries'):
            cur.execute(_policy(migration, table))
            cur.execute(f'CREATE POLICY tenant_isolation ON {table} USING (public.social_monitor_rls_workspace_match(tenant_id,workspace_id)) '
                        'WITH CHECK (public.social_monitor_rls_workspace_match(tenant_id,workspace_id))')
        cur.execute('RESET ROLE')
        cur.execute((REPO / 'prisma/migrations/20261229120000_scan_retry_fair_claim_order/migration.sql').read_text())
        for role in (fixture.OLD, fixture.OTHER):
            cur.execute(f'GRANT SELECT,INSERT,UPDATE,DELETE ON scan_attempts,scan_failure_queue_entries TO {role}')
            # PostgreSQL requires an UPDATE column privilege for SELECT FOR SHARE.
            cur.execute(f'GRANT UPDATE (id) ON source_scan_admissions TO {role}')
            cur.execute(f'GRANT EXECUTE ON FUNCTION public.source_active_admission_matches(uuid,uuid,uuid,uuid) TO {role}')
        cur.execute(f'GRANT SELECT,UPDATE,DELETE ON scan_failure_queue_entries TO {fixture.SYSTEM}')
        for binding, job, entry in ((fixture.A, fixture.JOB_A, ENTRY_A), (fixture.B, fixture.JOB_B, ENTRY_B)):
            cur.execute("INSERT INTO scan_attempts VALUES (%s,%s,%s,%s,'initial')", (job, fixture.TENANT, fixture.WORKSPACE, binding))
            cur.execute("INSERT INTO scan_failure_queue_entries(id,tenant_id,workspace_id,source_binding_id,scan_job_id,provider_key,payload) VALUES (%s,%s,%s,%s,%s,'fake-source','initial')", (entry, fixture.TENANT, fixture.WORKSPACE, binding, job))


def _assert_dispatcher_scope(case, source, dispatcher):
    fixture._scope(dispatcher)
    with dispatcher.cursor() as cur:
        cur.execute('SELECT id FROM scan_failure_queue_entries ORDER BY id')
        case.assertEqual([str(row[0]) for row in cur.fetchall()], [ENTRY_A, ENTRY_B])
        cur.execute("SELECT set_config('social_monitor.workspace_id',%s,true)", ('40000000-0000-4000-8000-000000000002',))
        cur.execute('SELECT id FROM scan_failure_queue_entries')
        case.assertEqual(cur.fetchall(), [])
        cur.execute("SELECT set_config('social_monitor.system_access','true',true)")
        cur.execute('SELECT id FROM source_scan_admissions')
        case.assertEqual(cur.fetchall(), [])
        cur.execute('SELECT id FROM scan_failure_queue_entries ORDER BY id')
        case.assertEqual([str(row[0]) for row in cur.fetchall()], [ENTRY_A, ENTRY_B])
        cur.execute(_claim_sql(), (2, 2, 300))
        case.assertEqual({str(row[0]) for row in cur.fetchall()}, {ENTRY_A, ENTRY_B})
    dispatcher.rollback()
    fixture._scope(source)
    with source.cursor() as cur:
        cur.execute("SELECT set_config('social_monitor.system_access','true',true)")
        cur.execute('SELECT id FROM scan_failure_queue_entries ORDER BY id')
        case.assertEqual([str(row[0]) for row in cur.fetchall()], [ENTRY_A])
        cur.execute("UPDATE scan_failure_queue_entries SET payload='forged' WHERE id=%s", (ENTRY_B,))
        case.assertEqual(cur.rowcount, 0)
        with case.assertRaises(psycopg2.errors.InsufficientPrivilege):
            cur.execute(f'SET ROLE {fixture.SYSTEM}')
    source.rollback()


def _claim_sql():
    adapter = (REPO / 'libs/ingestion/adapters/persistence/prisma/prisma-scan-failure-queue.adapter.ts').read_text()
    match = re.search(r'this\.prisma\.\$queryRaw<readonly Claimed\[\]>`(.*?)`', adapter, re.S)
    if match is None: raise AssertionError('actual retry claimant SQL not found')
    query = match.group(1).replace('${params.limit}', '%s').replace('${params.visibilityTimeoutSeconds}', '%s')
    if '${' in query: raise AssertionError('unexpected retry claimant interpolation')
    return query


def _admit_a(cur):
    cur.execute("INSERT INTO source_scan_admissions(id,tenant_id,workspace_id,source_binding_id,provider_key,scan_job_id,acquired_at) VALUES (%s,%s,%s,%s,'fake-source',%s,now())",
                (fixture.ADMISSION_A, fixture.TENANT, fixture.WORKSPACE, fixture.A, fixture.JOB_A))


def _assert_admission_immutable(case, a):
    fixture._scope(a)
    try:
        with a.cursor() as cur:
            for column, value, error_type in (('id', fixture.ADMISSION_B, psycopg2.errors.CheckViolation),
                                               ('scan_job_id', fixture.JOB_B, psycopg2.errors.InsufficientPrivilege),
                                               ('provider_key', 'forged', psycopg2.errors.InsufficientPrivilege)):
                cur.execute('SAVEPOINT immutable_check')
                with case.assertRaises(error_type):
                    cur.execute(f'UPDATE source_scan_admissions SET {column}=%s WHERE id=%s', (value, fixture.ADMISSION_A))
                cur.execute('ROLLBACK TO SAVEPOINT immutable_check')
    finally:
        a.rollback()


def _race(case, admin, a, b, revoker, table, key, a_id, b_id, operation):
    done = threading.Event()
    errors = []
    thread = None
    fixture._scope(a)
    with a.cursor() as cur:
        if operation == 'update':
            cur.execute(f"UPDATE {table} SET payload='held' WHERE {key}=%s RETURNING payload", (a_id,))
            case.assertEqual(cur.fetchall(), [('held',)])
        elif operation == 'delete':
            cur.execute(f'DELETE FROM {table} WHERE {key}=%s RETURNING {key}', (a_id,))
            case.assertEqual(len(cur.fetchall()), 1)
        else:
            _insert_a(cur, table, a_id)
    def revoke():
        try:
            with revoker.cursor() as cur:
                cur.execute('DELETE FROM source_scan_admissions WHERE id=%s', (fixture.ADMISSION_A,))
                if cur.rowcount != 1: raise RuntimeError('synthetic admission not revoked')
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
            if done.is_set(): raise AssertionError(f'{table} {operation} did not retain its admission')
            time.sleep(0.02)
        else: raise AssertionError(f'{table} {operation} revocation did not wait')
        fixture._scope(b)
        with b.cursor() as cur:
            cur.execute("SET LOCAL statement_timeout='3s'")
            cur.execute(f"UPDATE {table} SET payload='independent' WHERE {key}=%s RETURNING payload", (b_id,))
            case.assertEqual(cur.fetchall(), [('independent',)])
        b.commit()
        case.assertFalse(done.is_set())
        a.commit()
        case.assertTrue(done.wait(5))
        case.assertEqual(errors, [])
        fixture._scope(a)
        with a.cursor() as cur:
            cur.execute(f"UPDATE {table} SET payload='stale' WHERE {key}=%s", (a_id,))
            case.assertEqual(cur.rowcount, 0)
            cur.execute('SAVEPOINT stale_insert')
            with case.assertRaises(psycopg2.errors.InsufficientPrivilege):
                _insert_a(cur, table, a_id)
            cur.execute('ROLLBACK TO SAVEPOINT stale_insert')
        a.rollback()
    finally:
        try:
            try: a.rollback()
            finally: b.rollback()
            if thread is not None and thread.is_alive(): revoker.cancel()
            if thread is not None: thread.join(timeout=5)
            if thread is not None and thread.is_alive(): raise RuntimeError('workflow revoker did not stop')
        except BaseException:
            type(case).custody.unproven = True
            raise


def _insert_a(cur, table, entry_id):
    if table == 'scan_attempts':
        cur.execute("INSERT INTO scan_attempts VALUES (%s,%s,%s,%s,'inserted') RETURNING payload",
                    (fixture.JOB_A, fixture.TENANT, fixture.WORKSPACE, fixture.A))
    else:
        cur.execute("INSERT INTO scan_failure_queue_entries(id,tenant_id,workspace_id,source_binding_id,scan_job_id,provider_key,payload) VALUES (%s,%s,%s,%s,%s,'fake-source','inserted') RETURNING payload",
                    (entry_id, fixture.TENANT, fixture.WORKSPACE, fixture.A, fixture.JOB_A))
    if cur.fetchall() != [('inserted',)]: raise AssertionError('synthetic workflow insert not accepted')


def _forged_provider(case, admin, a):
    with admin.cursor() as cur: _admit_a(cur)
    fixture._scope(a)
    try:
        with a.cursor() as cur:
            with case.assertRaises(psycopg2.errors.InsufficientPrivilege):
                cur.execute("INSERT INTO scan_failure_queue_entries(id,tenant_id,workspace_id,source_binding_id,scan_job_id,provider_key,payload) VALUES (gen_random_uuid(),%s,%s,%s,%s,'other-source','forged')",
                            (fixture.TENANT, fixture.WORKSPACE, fixture.A, fixture.JOB_A))
    finally: a.rollback()
