"""Opt-in real PostgreSQL experiment; creates and destroys only its own empty cluster."""
import os
from pathlib import Path
import pwd
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from urllib.parse import quote
from source_containment import ContainmentCustody, TerminationState, run_contained

try:
    import psycopg2
except ImportError:
    psycopg2 = None

FULL_SCHEMA = os.environ.get('SOURCE_FENCE_FULL_SCHEMA') == '1'
ENABLED = os.environ.get('SOURCE_FENCE_PG_TEST') == '1' or FULL_SCHEMA
TENANT = '10000000-0000-4000-8000-000000000001'
WORKSPACE = '10000000-0000-4000-8000-000000000002'
A = '10000000-0000-4000-8000-000000000003'
B = '10000000-0000-4000-8000-000000000004'
HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]


@unittest.skipUnless(ENABLED, 'set SOURCE_FENCE_PG_TEST=1 to run a disposable PostgreSQL cluster')
class PostgresFencePrototype(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if psycopg2 is None or os.geteuid() == 0:
            raise RuntimeError('enabled PostgreSQL test requires psycopg2 and an unprivileged OS user')
        if FULL_SCHEMA and sys.platform != 'linux':
            raise RuntimeError('full-schema test requires Linux cgroup v2 containment')
        tools = {name: shutil.which(name) for name in ('initdb', 'pg_ctl')}
        if any(value is None for value in tools.values()):
            raise RuntimeError('enabled PostgreSQL test requires PostgreSQL server binaries')
        cls.tools = tools
        cls.tmp = tempfile.TemporaryDirectory(prefix='TEST-source-fence-pg-', dir='/tmp')
        cls.root = Path(cls.tmp.name)
        cls.data = cls.root / 'data'
        cls.user = pwd.getpwuid(os.geteuid()).pw_name
        cls.started = False
        cls.start_attempted = False
        cls.cleaning = False
        cls.custody = ContainmentCustody()
        cls.termination = TerminationState()
        cls.old_signals = {}
        if FULL_SCHEMA:
            for sig in (signal.SIGTERM, signal.SIGINT):
                cls.old_signals[sig] = signal.signal(sig, cls.termination.handle)
        try:
            with socket.socket() as sock:
                sock.bind(('127.0.0.1', 0))
                cls.port = sock.getsockname()[1]
            cls.run_tool('initdb', '-D', str(cls.data), '--auth=trust', '--encoding=UTF8', '--no-locale')
            cls.start_attempted = True
            cls.run_tool('pg_ctl', '-D', str(cls.data), '-l', str(cls.root / 'postgres.log'),
                         '-o', f'-h 127.0.0.1 -p {cls.port} -k {cls.root}', 'start')
            cls.started = True
            bootstrap = cls.connect(cls.user, 'postgres')
            try:
                bootstrap.autocommit = True
                with bootstrap.cursor() as cur:
                    cur.execute("SELECT current_setting('data_directory'), current_database()")
                    data, name = cur.fetchone()
                    if Path(data).resolve() != cls.data.resolve() or name != 'postgres':
                        raise RuntimeError('disposable bootstrap cluster identity mismatch')
                    cur.execute('CREATE DATABASE test_source_fence')
            finally:
                bootstrap.close()
            if FULL_SCHEMA:
                node = os.environ.get('SOURCE_FENCE_PRISMA_NODE')
                prisma = REPO / 'node_modules/prisma/build/index.js'
                if not node or not Path(node).is_file() or not prisma.is_file():
                    raise RuntimeError('full schema test requires SOURCE_FENCE_PRISMA_NODE and installed dependencies')
                env = os.environ.copy()
                env['DATABASE_URL'] = f'postgresql://{quote(cls.user)}@127.0.0.1:{cls.port}/test_source_fence'
                cls.run_prisma(node, env)
            db = cls.connect(cls.user)
            try:
                with db.cursor() as cur:
                    cur.execute("SELECT current_setting('data_directory'), current_database(), current_setting('server_version_num')::int")
                    data, name, version = cur.fetchone()
                    if Path(data).resolve() != cls.data.resolve() or name != 'test_source_fence' or version < 170000:
                        raise RuntimeError('disposable cluster identity mismatch')
                    cur.execute((HERE / 'postgres-fence-prototype.sql').read_text())
                db.commit()
            finally:
                db.close()
        except BaseException:
            try:
                cls.cleanup_cluster()
            finally:
                cls.restore_signals()
            raise

    @classmethod
    def run_tool(cls, name, *args):
        if not cls.cleaning:
            cls.termination.check()
        subprocess.run([cls.tools[name], *args], check=True, stdout=subprocess.DEVNULL,
                       stderr=subprocess.PIPE, text=True, timeout=30,
                       start_new_session=name == 'pg_ctl' and args[-1] == 'start')
        if not cls.cleaning:
            cls.termination.check()

    @classmethod
    def run_prisma(cls, node, env):
        cls.termination.check()
        run_contained([node, '--experimental-strip-types',
                       'ops/deploy/provider-isolation/run-contained-test.mts', 'prisma-push'],
                      cwd=REPO, env=env, timeout=120, custody=cls.custody, termination=cls.termination)

    @classmethod
    def restore_signals(cls):
        for sig, handler in cls.old_signals.items():
            signal.signal(sig, handler)

    @classmethod
    def connect(cls, user, dbname='test_source_fence'):
        return psycopg2.connect(host='127.0.0.1', port=cls.port, dbname=dbname, user=user,
                                connect_timeout=5, options='-c statement_timeout=20000')

    @classmethod
    def cleanup_cluster(cls):
        cls.cleaning = True
        if cls.custody.unproven or (cls.start_attempted and not cls.started):
            cls.tmp._finalizer.detach()
            print(f'Synthetic PostgreSQL containment or startup unconfirmed; retained {cls.root}')
            return
        try:
            if cls.started:
                cls.run_tool('pg_ctl', '-D', str(cls.data), '-m', 'immediate', 'stop')
        except BaseException:
            # Do not remove a cluster directory if the server may still run.
            cls.tmp._finalizer.detach()
            raise
        cls.tmp.cleanup()

    @classmethod
    def tearDownClass(cls):
        try:
            cls.cleanup_cluster()
        finally:
            cls.restore_signals()
        cls.termination.check()

    def setUp(self):
        self.termination.check()

    def tearDown(self):
        self.termination.check()

    def test_candidate_cursor_generation_sql(self):
        from cursor_generation_sql_check import check_cursor_generation_sql
        check_cursor_generation_sql(self)

    def test_workflow_admission_raw_sql(self):
        from workflow_admission_sql_check import check_workflow_admission_sql
        check_workflow_admission_sql(self)

    def test_lease_admission_raw_sql(self):
        from lease_admission_sql_check import check_lease_admission_sql
        check_lease_admission_sql(self)

    def test_candidate_memory_admission_raw_sql(self):
        from candidate_memory_admission_sql_check import check_candidate_memory_admission_sql
        check_candidate_memory_admission_sql(self)

    def test_observation_admission_raw_insert_race(self):
        from observation_admission_race_check import check_observation_admission_race
        check_observation_admission_race(self)

    def test_observation_api_experiment(self):
        from observation_api_check import check
        check(self)

    def test_publication_reader_is_workspace_scoped(self):
        from publication_reader_sql_check import check_publication_reader
        check_publication_reader(self)

    def test_per_attempt_cursor_fence(self):
        from attempt_fence_experiment_checks import check_attempt_fence
        check_attempt_fence(self)

    def test_attempt_bound_candidate_admission(self):
        from attempt_bound_candidate_check import check
        check(self)

    def test_retry_claim_fairness(self):
        from retry_fairness_sql_check import check
        check(self)

    def test_retry_migration_without_application_role(self):
        from retry_fairness_sql_check import check_without_application_role
        check_without_application_role(self)

    def test_scan_cursor_prototype_has_its_own_conflict_key(self):
        # The isolated CAS experiment must not depend on Prisma's distinct
        # generation-scoped cursor index.
        bootstrap = self.connect(self.user, 'postgres')
        bootstrap.autocommit = True
        db = None
        created = False
        sql = (HERE / 'postgres-scan-cursor-prototype.sql').read_text()
        table = sql[sql.index('CREATE TABLE source_fence_test.scan_cursor_checkpoints'):sql.index('CREATE TABLE source_fence_test.scan_batches')]
        try:
            with bootstrap.cursor() as cur: cur.execute('CREATE DATABASE test_scan_cursor_prototype_key')
            created = True
            db = self.connect(self.user, 'test_scan_cursor_prototype_key')
            db.autocommit = True
            with db.cursor() as cur:
                cur.execute('CREATE SCHEMA source_fence_test')
                cur.execute(table)
                insert = ('INSERT INTO source_fence_test.scan_cursor_checkpoints '
                          '(id,tenant_id,workspace_id,source_binding_id,provider_key,cursor_payload,updated_at) '
                          "VALUES (gen_random_uuid(),%s,%s,%s,'fixture','{}',now()) "
                          'ON CONFLICT (tenant_id,source_binding_id,provider_key) DO NOTHING RETURNING id')
                cur.execute(insert, (TENANT, WORKSPACE, A))
                self.assertEqual(len(cur.fetchall()), 1)
                cur.execute(insert, (TENANT, WORKSPACE, A))
                self.assertEqual(cur.fetchall(), [])
        finally:
            if db is not None: db.close()
            try:
                if created and not type(self).custody.unproven:
                    with bootstrap.cursor() as cur: cur.execute('DROP DATABASE test_scan_cursor_prototype_key')
            finally:
                bootstrap.close()

    @unittest.skipUnless(FULL_SCHEMA, 'set SOURCE_FENCE_FULL_SCHEMA=1 for the candidate migration case')
    def test_z_candidate_job_and_policy_admissions_are_source_scoped(self):
        from candidate_scan_rls_check import check_candidate_scan_rls
        check_candidate_scan_rls(self)

    @unittest.skipUnless(FULL_SCHEMA, 'set SOURCE_FENCE_FULL_SCHEMA=1 for the real feed schema case')
    def test_real_feed_dedupe_can_block_another_provider(self):
        from feed_dedupe_contention_check import check_feed_dedupe_contention
        check_feed_dedupe_contention(self)

    def test_minimal_feed_dedupe_contention_harness(self):
        from feed_dedupe_contention_check import check_feed_dedupe_contention
        database = 'test_source_fence_feed_minimal'
        admin = self.connect(self.user, 'postgres')
        admin.autocommit = True
        created = False
        try:
            with admin.cursor() as cur:
                cur.execute('CREATE DATABASE test_source_fence_feed_minimal')
                created = True
            db = self.connect(self.user, database)
            try:
                with db.cursor() as cur:
                    cur.execute('''CREATE TABLE source_items(id uuid PRIMARY KEY,tenant_id uuid,workspace_id uuid,
                      source_binding_id uuid,provider_key text,provider_item_id text,canonical_url text,title text,body text,
                      published_at timestamptz,content_hash text,observed_at timestamptz,metadata jsonb);
                      CREATE TABLE feed_items(id uuid PRIMARY KEY,tenant_id uuid,workspace_id uuid,interest_id uuid,
                      source_item_id uuid REFERENCES source_items(id),source_binding_id uuid,provider_key text,
                      dedupe_key text,canonical_url text,title text,body_preview text,published_at timestamptz,
                      observed_at timestamptz,updated_at timestamptz, UNIQUE(tenant_id,interest_id,dedupe_key))''')
                db.commit()
            finally:
                db.close()
            check_feed_dedupe_contention(self, database)
        finally:
            try:
                if created and not type(self).custody.unproven:
                    with admin.cursor() as cur: cur.execute('DROP DATABASE test_source_fence_feed_minimal')
            finally:
                admin.close()

    def test_reader_locks_only_authenticated_workspace_without_write_access(self):
        admin, reader, source = (self.connect(user) for user in
                                 (self.user, 'source_fence_reader', 'source_fence_b'))
        admin.autocommit = True
        other_tenant = '20000000-0000-4000-8000-000000000001'
        other_workspace = '20000000-0000-4000-8000-000000000002'
        try:
            with admin.cursor() as cur:
                cur.execute("INSERT INTO source_fence_test.items VALUES (100,%s,%s,%s,'owned'),"
                            "(101,%s,%s,%s,'other'),(102,%s,%s,%s,'other workspace'),"
                            "(103,%s,%s,%s,'other tenant')",
                            (TENANT, WORKSPACE, A, other_tenant, other_workspace, B,
                             TENANT, other_workspace, B, other_tenant, WORKSPACE, B))
            with reader.cursor() as cur:
                cur.execute("SELECT set_config('social_monitor.tenant_id',%s,true), "
                            "set_config('social_monitor.workspace_id',%s,true)", (other_tenant, other_workspace))
                with self.assertRaises(psycopg2.errors.InsufficientPrivilege):
                    cur.execute('SELECT * FROM source_fence_test.lock_workspace_items(%s,%s)', (other_tenant, other_workspace))
            reader.rollback()
            for requested_tenant, requested_workspace in ((TENANT, other_workspace), (other_tenant, WORKSPACE), (None, WORKSPACE)):
                with reader.cursor() as cur:
                    with self.assertRaises(psycopg2.errors.InsufficientPrivilege):
                        cur.execute('SELECT * FROM source_fence_test.lock_workspace_items(%s,%s)',
                                    (requested_tenant, requested_workspace))
                reader.rollback()
            with reader.cursor() as cur:
                with self.assertRaises(psycopg2.errors.InsufficientPrivilege):
                    cur.execute('UPDATE source_fence_test.reader_scopes SET workspace=%s', (other_workspace,))
            reader.rollback()
            with reader.cursor() as cur:
                with self.assertRaises(psycopg2.errors.InsufficientPrivilege):
                    cur.execute('SELECT * FROM source_fence_test.items')
            reader.rollback()
            with reader.cursor() as cur:
                with self.assertRaises(psycopg2.errors.InsufficientPrivilege):
                    cur.execute("UPDATE source_fence_test.items SET payload='changed' WHERE id=100")
            reader.rollback()
            with source.cursor() as cur:
                with self.assertRaises(psycopg2.errors.InsufficientPrivilege):
                    cur.execute('SET ROLE source_fence_reader')
            source.rollback()
            with source.cursor() as cur:
                with self.assertRaises(psycopg2.errors.InsufficientPrivilege):
                    cur.execute('SELECT * FROM source_fence_test.lock_workspace_items(%s,%s)', (TENANT, WORKSPACE))
            source.rollback()
            with reader.cursor() as cur:
                cur.execute('SELECT * FROM source_fence_test.lock_workspace_items(%s,%s)', (TENANT, WORKSPACE))
                self.assertEqual(cur.fetchall(), [(100, 'owned')])
            with admin.cursor() as cur:
                cur.execute("UPDATE source_fence_test.items SET payload='independent' WHERE id IN (101,102,103)")
                self.assertEqual(cur.rowcount, 3)
                cur.execute("SET statement_timeout='100ms'")
                with self.assertRaises(psycopg2.errors.QueryCanceled):
                    cur.execute("UPDATE source_fence_test.items SET payload='blocked' WHERE id=100")
                with self.assertRaises(psycopg2.errors.QueryCanceled):
                    cur.execute("DELETE FROM source_fence_test.reader_scopes WHERE role_name='source_fence_reader'")
                cur.execute("SET statement_timeout='20s'")
            reader.rollback()
            with admin.cursor() as cur:
                cur.execute("UPDATE source_fence_test.items SET payload='released' WHERE id=100")
                self.assertEqual(cur.rowcount, 1)
                cur.execute("DELETE FROM source_fence_test.reader_scopes WHERE role_name='source_fence_reader'")
                self.assertEqual(cur.rowcount, 1)
            with reader.cursor() as cur:
                with self.assertRaises(psycopg2.errors.InsufficientPrivilege):
                    cur.execute('SELECT * FROM source_fence_test.lock_workspace_items(%s,%s)', (TENANT, WORKSPACE))
        finally:
            failures = []
            for db in (reader, source):
                try: db.rollback()
                except BaseException as error: failures.append(error)
            try:
                with admin.cursor() as cur:
                    cur.execute('DELETE FROM source_fence_test.items WHERE id IN (100,101,102,103)')
            except BaseException as error: failures.append(error)
            for db in (admin, reader, source):
                try: db.close()
                except BaseException as error: failures.append(error)
            if failures:
                type(self).custody.unproven = True
                raise RuntimeError('synthetic reader cleanup unproven') from failures[0]

    def test_revocation_waits_for_only_its_own_transactions(self):
        admin, a, b, stale = (self.connect(user) for user in
                              (self.user, 'source_fence_a', 'source_fence_b', 'source_fence_a'))
        admin.autocommit = True
        a.autocommit = True
        b.autocommit = True
        revoke_done = threading.Event()
        errors = []
        revoker = None
        try:
            with admin.cursor() as cur:
                cur.execute("SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname IN ('source_fence_a','source_fence_b') ORDER BY rolname")
                self.assertEqual(cur.fetchall(), [('source_fence_a', False, False), ('source_fence_b', False, False)])
            with a.cursor() as cur:
                cur.execute("INSERT INTO source_fence_test.items VALUES (1,%s,%s,%s,'synthetic')", (TENANT, WORKSPACE, A))
                cur.execute("SELECT set_config('app.source_binding_id', %s, false)", (B,))
                with self.assertRaises(psycopg2.errors.InsufficientPrivilege):
                    cur.execute("INSERT INTO source_fence_test.items VALUES (2,%s,%s,%s,'synthetic')", (TENANT, WORKSPACE, B))
                with self.assertRaises(psycopg2.errors.InsufficientPrivilege):
                    cur.execute('SET ROLE source_fence_b')
                with self.assertRaises(psycopg2.errors.InsufficientPrivilege):
                    cur.execute('UPDATE source_fence_test.authorities SET active = true')
            with b.cursor() as cur:
                cur.execute("INSERT INTO source_fence_test.items VALUES (3,%s,%s,%s,'synthetic')", (TENANT, WORKSPACE, B))
                cur.execute('SELECT id FROM source_fence_test.items ORDER BY id')
                self.assertEqual(cur.fetchall(), [(3,)])
                cur.execute("UPDATE source_fence_test.items SET payload='changed' WHERE id=1")
                self.assertEqual(cur.rowcount, 0)

            # Establish an old repeatable-read snapshot before revocation.
            stale.set_session(isolation_level='REPEATABLE READ')
            with stale.cursor() as cur:
                cur.execute('SELECT count(*) FROM pg_catalog.pg_roles')
                cur.fetchone()
            a.autocommit = False
            with a.cursor() as cur:
                cur.execute("INSERT INTO source_fence_test.items VALUES (4,%s,%s,%s,'synthetic')", (TENANT, WORKSPACE, A))
            # NOLOGIN alone does not close an existing session or transaction.
            with admin.cursor() as cur:
                cur.execute('ALTER ROLE source_fence_a NOLOGIN')
            with a.cursor() as cur:
                cur.execute("INSERT INTO source_fence_test.items VALUES (9,%s,%s,%s,'still open')", (TENANT, WORKSPACE, A))

            revoke = self.connect(self.user)
            revoke.autocommit = True
            with revoke.cursor() as cur:
                cur.execute('SELECT pg_backend_pid()')
                revoke_pid = cur.fetchone()[0]

            def close_authority():
                try:
                    with revoke.cursor() as cur:
                        cur.execute("SET statement_timeout = '10s'")
                        cur.execute("UPDATE source_fence_test.authorities SET active=false WHERE role_oid=(SELECT oid FROM pg_roles WHERE rolname='source_fence_a')")
                        if cur.rowcount != 1:
                            raise AssertionError('wrong authority row count')
                except BaseException as error:
                    errors.append(error)
                finally:
                    revoke_done.set()
                    revoke.close()

            revoker = threading.Thread(target=close_authority, daemon=True)
            revoker.start()
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                with admin.cursor() as cur:
                    cur.execute("SELECT wait_event_type FROM pg_stat_activity WHERE pid=%s", (revoke_pid,))
                    row = cur.fetchone()
                if row and row[0] == 'Lock':
                    break
                if revoke_done.wait(0.02):
                    self.fail(f'revocation finished before source A closed: {errors}')
            else:
                self.fail('revocation did not reach a database lock wait')
            with b.cursor() as cur:
                cur.execute("INSERT INTO source_fence_test.items VALUES (5,%s,%s,%s,'synthetic')", (TENANT, WORKSPACE, B))
            self.assertFalse(revoke_done.is_set())
            a.commit()
            self.assertTrue(revoke_done.wait(5))
            self.assertEqual(errors, [])
            with a.cursor() as cur:
                with self.assertRaises(psycopg2.errors.InsufficientPrivilege):
                    cur.execute("INSERT INTO source_fence_test.items VALUES (6,%s,%s,%s,'late')", (TENANT, WORKSPACE, A))
            a.rollback()
            with stale.cursor() as cur:
                with self.assertRaises((psycopg2.errors.SerializationFailure, psycopg2.errors.InsufficientPrivilege)):
                    cur.execute("INSERT INTO source_fence_test.items VALUES (7,%s,%s,%s,'late')", (TENANT, WORKSPACE, A))
            stale.rollback()
            with b.cursor() as cur:
                cur.execute("INSERT INTO source_fence_test.items VALUES (8,%s,%s,%s,'synthetic')", (TENANT, WORKSPACE, B))
        finally:
            a.rollback()
            if revoker is not None:
                revoker.join(timeout=12)
            for db in (admin, a, b, stale):
                db.close()

    @unittest.skipUnless(FULL_SCHEMA, 'set SOURCE_FENCE_FULL_SCHEMA=1 for the Prisma schema case')
    def test_real_candidate_table_needs_restrictive_policy_with_tenant_rls(self):
        admin = self.connect(self.user)
        admin.autocommit = True
        a = b = legacy = None
        revoker = None
        revoke_done = threading.Event()
        revoke_errors = []
        created_roles = []
        migration = (REPO / 'prisma/migrations/20260723153000_tenant_row_level_security/migration.sql').read_text()
        start = migration.index('CREATE OR REPLACE FUNCTION public.social_monitor_rls_system_access()')
        end = migration.index('DO $tenant_root_rls$')
        try:
            with admin.cursor() as cur:
                cur.execute('CREATE ROLE social_monitor_tenant_system_runtime NOLOGIN')
                created_roles.append('social_monitor_tenant_system_runtime')
                cur.execute('CREATE ROLE source_fence_legacy LOGIN NOINHERIT NOBYPASSRLS')
                created_roles.append('source_fence_legacy')
                cur.execute(migration[start:end])
                cur.execute('ALTER TABLE public.source_candidate_memory ENABLE ROW LEVEL SECURITY')
                cur.execute('ALTER TABLE public.source_candidate_memory FORCE ROW LEVEL SECURITY')
                # This is the exact generic tenant policy expression generated
                # for this table by the migration's tenant-workspace loop.
                cur.execute('CREATE POLICY tenant_isolation ON public.source_candidate_memory '
                            'USING (public.social_monitor_rls_workspace_match(tenant_id, workspace_id)) '
                            'WITH CHECK (public.social_monitor_rls_workspace_match(tenant_id, workspace_id))')
                cur.execute('GRANT SELECT, INSERT, UPDATE, DELETE ON public.source_candidate_memory '
                            'TO source_fence_a, source_fence_b, source_fence_legacy')
                cur.execute('CREATE POLICY candidate_scope ON public.source_candidate_memory '
                            'TO source_fence_a, source_fence_b '
                            'USING (source_fence_test.authorized(tenant_id, workspace_id, source_binding_id)) '
                            'WITH CHECK (source_fence_test.authorized(tenant_id, workspace_id, source_binding_id))')
            a, b, legacy = (self.connect(role) for role in
                            ('source_fence_a', 'source_fence_b', 'source_fence_legacy'))
            for db in (a, b, legacy):
                db.autocommit = True
                with db.cursor() as cur:
                    cur.execute("SELECT set_config('social_monitor.tenant_id', %s, false), "
                                "set_config('social_monitor.workspace_id', %s, false)", (TENANT, WORKSPACE))
            insert = ('INSERT INTO public.source_candidate_memory '
                      '(id,tenant_id,workspace_id,interest_id,source_binding_id,provider_key,provider_item_id,'
                      'scope_fingerprint,fingerprint,policy_version,decision,reason_code,expires_at,first_seen_at,last_seen_at,updated_at) '
                      "VALUES (%s,%s,%s,%s,%s,'synthetic','synthetic','synthetic','synthetic','synthetic',"
                      "'processed','already_processed',now()+interval '1 day',now(),now(),now())")
            interest = '10000000-0000-4000-8000-000000000005'
            id_a = '20000000-0000-4000-8000-000000000001'
            id_b = '20000000-0000-4000-8000-000000000002'
            # Permissive policies combine with OR: this cross-binding insert
            # succeeds despite the source policy and proves the hazard.
            with a.cursor() as cur:
                cur.execute(insert, (id_b, TENANT, WORKSPACE, interest, B))
            with admin.cursor() as cur:
                cur.execute('DELETE FROM public.source_candidate_memory WHERE id=%s', (id_b,))
                cur.execute('DROP POLICY candidate_scope ON public.source_candidate_memory')
                cur.execute('CREATE POLICY candidate_scope ON public.source_candidate_memory AS RESTRICTIVE '
                            'TO source_fence_a, source_fence_b '
                            'USING (source_fence_test.authorized(tenant_id, workspace_id, source_binding_id)) '
                            'WITH CHECK (source_fence_test.authorized(tenant_id, workspace_id, source_binding_id))')
                cur.execute("SELECT permissive FROM pg_policies WHERE schemaname='public' "
                            "AND tablename='source_candidate_memory' AND policyname='candidate_scope'")
                self.assertEqual(cur.fetchone(), ('RESTRICTIVE',))
            with a.cursor() as cur:
                cur.execute(insert, (id_a, TENANT, WORKSPACE, interest, A))
                with self.assertRaises(psycopg2.errors.InsufficientPrivilege):
                    cur.execute(insert, (id_b, TENANT, WORKSPACE, interest, B))
                with self.assertRaises(psycopg2.errors.InsufficientPrivilege):
                    cur.execute('UPDATE public.source_candidate_memory SET source_binding_id=%s WHERE id=%s', (B, id_a))
                with self.assertRaises(psycopg2.errors.InsufficientPrivilege):
                    cur.execute('SET ROLE source_fence_legacy')
                cur.execute("SELECT set_config('social_monitor.tenant_id', %s, false)",
                            ('30000000-0000-4000-8000-000000000001',))
                cur.execute("SELECT set_config('social_monitor.system_access', 'true', false)")
                cur.execute('SELECT id FROM public.source_candidate_memory')
                self.assertEqual(cur.fetchall(), [])
                cur.execute("SELECT set_config('social_monitor.tenant_id', %s, false)", (TENANT,))
            with b.cursor() as cur:
                cur.execute(insert, (id_b, TENANT, WORKSPACE, interest, B))
                cur.execute('SELECT id FROM public.source_candidate_memory')
                self.assertEqual([str(row[0]) for row in cur.fetchall()], [id_b])
                cur.execute('DELETE FROM public.source_candidate_memory WHERE id=%s', (id_a,))
                self.assertEqual(cur.rowcount, 0)
            with legacy.cursor() as cur:
                cur.execute('SELECT count(*) FROM public.source_candidate_memory')
                self.assertEqual(cur.fetchone(), (2,))
                with self.assertRaises(psycopg2.errors.InsufficientPrivilege):
                    cur.execute('SET ROLE source_fence_a')

            # Real source-item identity is shared across bindings. Test the
            # collision rather than assuming binding-filtered RLS is sufficient.
            with admin.cursor() as cur:
                cur.execute('ALTER TABLE public.source_items ENABLE ROW LEVEL SECURITY')
                cur.execute('ALTER TABLE public.source_items FORCE ROW LEVEL SECURITY')
                cur.execute('CREATE POLICY tenant_isolation ON public.source_items '
                            'USING (public.social_monitor_rls_workspace_match(tenant_id, workspace_id)) '
                            'WITH CHECK (public.social_monitor_rls_workspace_match(tenant_id, workspace_id))')
                cur.execute('CREATE POLICY item_scope ON public.source_items AS RESTRICTIVE '
                            'TO source_fence_a, source_fence_b '
                            'USING (source_fence_test.authorized(tenant_id, workspace_id, source_binding_id)) '
                            'WITH CHECK (source_fence_test.authorized(tenant_id, workspace_id, source_binding_id))')
                cur.execute('GRANT SELECT, INSERT, UPDATE, DELETE ON public.source_items TO source_fence_a, source_fence_b')
            insert_item = ('INSERT INTO public.source_items '
                           '(id,tenant_id,workspace_id,source_binding_id,provider_key,provider_item_id,canonical_url,'
                           'title,body,published_at,content_hash,observed_at,metadata) '
                           "VALUES (%s,%s,%s,%s,'synthetic-provider','shared-item','https://example.test/item',"
                           "'synthetic','synthetic',now(),'synthetic',now(),'{}') ")
            item_a = '40000000-0000-4000-8000-000000000001'
            item_b = '40000000-0000-4000-8000-000000000002'
            with a.cursor() as cur:
                cur.execute(insert_item, (item_a, TENANT, WORKSPACE, A))
            with b.cursor() as cur:
                cur.execute('SELECT id FROM public.source_items')
                self.assertEqual(cur.fetchall(), [])
                with self.assertRaises(psycopg2.errors.InsufficientPrivilege):
                    cur.execute(insert_item + 'ON CONFLICT (tenant_id,workspace_id,provider_key,provider_item_id) '
                                'DO UPDATE SET title=EXCLUDED.title', (item_b, TENANT, WORKSPACE, B))
                cur.execute(insert_item + 'ON CONFLICT (tenant_id,workspace_id,provider_key,provider_item_id) '
                            'DO NOTHING RETURNING id', (item_b, TENANT, WORKSPACE, B))
                self.assertEqual(cur.fetchall(), [])
            self.exercise_shared_identity(admin, a, b)

            a.autocommit = False
            with a.cursor() as cur:
                cur.execute("UPDATE public.source_candidate_memory SET fingerprint='in-flight' WHERE id=%s", (id_a,))
                self.assertEqual(cur.rowcount, 1)
            revoke = self.connect(self.user)
            revoke.autocommit = True
            with revoke.cursor() as cur:
                cur.execute('SELECT pg_backend_pid()')
                revoke_pid = cur.fetchone()[0]

            def close_actual_authority():
                try:
                    with revoke.cursor() as cur:
                        cur.execute("SET statement_timeout='10s'")
                        cur.execute("UPDATE source_fence_test.authorities SET active=false "
                                    "WHERE role_oid=(SELECT oid FROM pg_roles WHERE rolname='source_fence_a')")
                        if cur.rowcount != 1:
                            raise AssertionError('wrong authority row count')
                except BaseException as error:
                    revoke_errors.append(error)
                finally:
                    revoke_done.set()
                    revoke.close()

            revoker = threading.Thread(target=close_actual_authority, daemon=True)
            revoker.start()
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                with admin.cursor() as cur:
                    cur.execute('SELECT wait_event_type FROM pg_stat_activity WHERE pid=%s', (revoke_pid,))
                    row = cur.fetchone()
                if row and row[0] == 'Lock':
                    break
                if revoke_done.wait(0.02):
                    self.fail(f'actual-table revocation finished before source A closed: {revoke_errors}')
            else:
                self.fail('actual-table revocation did not reach a database lock wait')
            with b.cursor() as cur:
                cur.execute("UPDATE public.source_candidate_memory SET fingerprint='independent' WHERE id=%s", (id_b,))
                self.assertEqual(cur.rowcount, 1)
            self.assertFalse(revoke_done.is_set())
            a.commit()
            self.assertTrue(revoke_done.wait(5))
            self.assertEqual(revoke_errors, [])
            with a.cursor() as cur:
                cur.execute("UPDATE public.source_candidate_memory SET fingerprint='late' WHERE id=%s", (id_a,))
                self.assertEqual(cur.rowcount, 0)
            a.rollback()
        finally:
            if a is not None:
                a.rollback()
            if revoker is not None:
                revoker.join(timeout=12)
                # The other isolated test exercises a fresh authority lifecycle.
                with admin.cursor() as cur:
                    cur.execute("UPDATE source_fence_test.authorities SET active=true "
                                "WHERE role_oid=(SELECT oid FROM pg_roles WHERE rolname='source_fence_a')")
            for db in (a, b, legacy):
                if db is not None:
                    db.close()
            try:
                with admin.cursor() as cur:
                    for role in reversed(created_roles):
                        cur.execute(f'DROP OWNED BY {role}')
                        cur.execute(f'DROP ROLE {role}')
            finally:
                admin.close()

    def exercise_shared_identity(self, admin, a, b):
        with admin.cursor() as cur:
            cur.execute('REVOKE INSERT, UPDATE, DELETE ON public.source_items FROM source_fence_a, source_fence_b')
            cur.execute((HERE / 'postgres-canonical-item-prototype.sql').read_text())
        call = ('SELECT source_fence_test.record_observation('
                '%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)')
        def observe(db, binding, item_id, external_id, title, observed='2026-12-02T00:00:00Z',
                    provider='synthetic-provider'):
            with db.cursor() as cur:
                cur.execute(call, (TENANT, WORKSPACE, binding, item_id, provider, external_id,
                                   'https://example.test/synthetic', title, 'synthetic body', observed))
                return str(cur.fetchone()[0])

        item_a = '40000000-0000-4000-8000-000000000001'
        item_b = '40000000-0000-4000-8000-000000000002'
        self.assertEqual(observe(a, A, item_a, 'shared-item', 'A observation'), item_a)
        self.assertEqual(observe(b, B, item_b, 'shared-item', 'B observation'), item_a)
        self.assertEqual(observe(b, B, item_b, 'shared-item', 'old B observation', '2026-12-01T00:00:00Z'), item_a)
        with b.cursor() as cur:
            cur.execute('SELECT source_binding_id,title FROM source_fence_test.item_observations')
            self.assertEqual([(str(binding), title) for binding, title in cur.fetchall()], [(B, 'B observation')])
            with self.assertRaises(psycopg2.errors.InsufficientPrivilege):
                cur.execute("UPDATE source_fence_test.item_observations SET title='tampered'")
            with self.assertRaises(psycopg2.errors.InsufficientPrivilege):
                cur.execute("UPDATE public.source_items SET title='tampered'")
        with self.assertRaises(psycopg2.errors.InsufficientPrivilege):
            observe(b, A, item_b, 'shared-item', 'spoofed binding')
        with self.assertRaises(psycopg2.errors.InsufficientPrivilege):
            observe(b, B, item_b, 'shared-item', 'spoofed provider', provider='other-provider')
        with admin.cursor() as cur:
            cur.execute('SELECT source_binding_id,title FROM source_fence_test.item_observations ORDER BY source_binding_id')
            self.assertEqual([(str(binding), title) for binding, title in cur.fetchall()], [(A, 'A observation'), (B, 'B observation')])
            cur.execute('SELECT count(*), min(title) FROM public.source_items WHERE provider_item_id=%s', ('shared-item',))
            self.assertEqual(cur.fetchone(), (1, 'synthetic'))

        # If the first source rolls back, no orphan identity or observation
        # prevents the other source from creating its own canonical identity.
        a.autocommit = False
        rolled_back = '40000000-0000-4000-8000-000000000003'
        surviving = '40000000-0000-4000-8000-000000000004'
        self.assertEqual(observe(a, A, rolled_back, 'rolled-back', 'discarded'), rolled_back)
        a.rollback()
        a.autocommit = True
        self.assertEqual(observe(b, B, surviving, 'rolled-back', 'surviving'), surviving)

        # A same-identity conflict waits for A's outcome, but an unrelated B
        # observation is not serialized behind that conflict.
        concurrent_a = '40000000-0000-4000-8000-000000000005'
        concurrent_b = '40000000-0000-4000-8000-000000000006'
        independent_b = '40000000-0000-4000-8000-000000000007'
        a.autocommit = False
        self.assertEqual(observe(a, A, concurrent_a, 'concurrent', 'A concurrent'), concurrent_a)
        waiting = self.connect('source_fence_b')
        waiting.autocommit = True
        with waiting.cursor() as cur:
            cur.execute("SET statement_timeout='10s'")
            cur.execute('SELECT pg_backend_pid()')
            waiting_pid = cur.fetchone()[0]
        finished = threading.Event()
        outcome = []

        def observe_conflict():
            try:
                outcome.append(observe(waiting, B, concurrent_b, 'concurrent', 'B concurrent'))
            except BaseException as error:
                outcome.append(error)
            finally:
                finished.set()
                waiting.close()

        worker = threading.Thread(target=observe_conflict, daemon=True)
        worker.start()
        try:
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                with admin.cursor() as cur:
                    cur.execute('SELECT wait_event_type FROM pg_stat_activity WHERE pid=%s', (waiting_pid,))
                    row = cur.fetchone()
                if row and row[0] == 'Lock':
                    break
                if finished.wait(0.02):
                    self.fail(f'shared-identity writer did not wait for its conflict: {outcome}')
            else:
                self.fail('shared-identity writer did not reach a database lock wait')
            self.assertEqual(observe(b, B, independent_b, 'independent', 'independent B'), independent_b)
            self.assertFalse(finished.is_set())
            a.commit()
            self.assertTrue(finished.wait(5))
            self.assertEqual(outcome, [concurrent_a])
        finally:
            a.rollback()
            worker.join(timeout=12)
            a.autocommit = True

        stage = 'SELECT source_fence_test.stage_observation(%s,%s,%s,%s,%s,%s,%s,%s)'
        def stage_source(db, binding, title):
            with db.cursor() as cur:
                cur.execute(stage, (TENANT, WORKSPACE, binding, 'synthetic-provider',
                                    'shared-inbox-item', title, 'synthetic body', '2026-12-02T00:00:00Z'))
        a.autocommit = False
        try:
            stage_source(a, A, 'A uncommitted')
            with b.cursor() as cur:
                cur.execute("SET statement_timeout='1500ms'")
            # This commits while A's transaction is still open, even though
            # both observations refer to the exact same provider/item key.
            stage_source(b, B, 'B committed')
            with b.cursor() as cur:
                cur.execute('SELECT source_binding_id,title FROM source_fence_test.staged_observations')
                self.assertEqual([(str(binding), title) for binding, title in cur.fetchall()], [(B, 'B committed')])
            with self.assertRaises(psycopg2.errors.InsufficientPrivilege):
                stage_source(b, A, 'spoofed')
            a.rollback()
            with admin.cursor() as cur:
                cur.execute('SELECT source_binding_id,title FROM source_fence_test.staged_observations')
                self.assertEqual([(str(binding), title) for binding, title in cur.fetchall()], [(B, 'B committed')])
        finally:
            a.rollback()
            a.autocommit = True
            with b.cursor() as cur:
                cur.execute("SET statement_timeout='20s'")
        from materializer_experiment_checks import check_materialization
        check_materialization(self, admin, a, b, HERE)
        from scan_cursor_experiment_checks import check_scan_cursor
        check_scan_cursor(self, admin, a, b, HERE)


if __name__ == '__main__':
    unittest.main()
