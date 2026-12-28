"""Opt-in real PostgreSQL experiment; creates and destroys only its own empty cluster."""
import os
from pathlib import Path
import pwd
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import unittest

try:
    import psycopg2
except ImportError:
    psycopg2 = None

ENABLED = os.environ.get('SOURCE_FENCE_PG_TEST') == '1'
TENANT = '10000000-0000-4000-8000-000000000001'
WORKSPACE = '10000000-0000-4000-8000-000000000002'
A = '10000000-0000-4000-8000-000000000003'
B = '10000000-0000-4000-8000-000000000004'
HERE = Path(__file__).resolve().parent


@unittest.skipUnless(ENABLED, 'set SOURCE_FENCE_PG_TEST=1 to run a disposable PostgreSQL cluster')
class PostgresFencePrototype(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if psycopg2 is None or os.geteuid() == 0:
            raise RuntimeError('enabled PostgreSQL test requires psycopg2 and an unprivileged OS user')
        tools = {name: shutil.which(name) for name in ('initdb', 'pg_ctl')}
        if any(value is None for value in tools.values()):
            raise RuntimeError('enabled PostgreSQL test requires PostgreSQL server binaries')
        cls.tools = tools
        cls.tmp = tempfile.TemporaryDirectory(prefix='TEST-source-fence-pg-', dir='/tmp')
        cls.root = Path(cls.tmp.name)
        cls.data = cls.root / 'data'
        cls.user = pwd.getpwuid(os.geteuid()).pw_name
        cls.started = False
        try:
            with socket.socket() as sock:
                sock.bind(('127.0.0.1', 0))
                cls.port = sock.getsockname()[1]
            cls.run_tool('initdb', '-D', str(cls.data), '--auth=trust', '--encoding=UTF8', '--no-locale')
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
            cls.cleanup_cluster()
            raise

    @classmethod
    def run_tool(cls, name, *args):
        subprocess.run([cls.tools[name], *args], check=True, stdout=subprocess.DEVNULL,
                       stderr=subprocess.PIPE, text=True, timeout=30)

    @classmethod
    def connect(cls, user, dbname='test_source_fence'):
        return psycopg2.connect(host='127.0.0.1', port=cls.port, dbname=dbname, user=user,
                                connect_timeout=5)

    @classmethod
    def cleanup_cluster(cls):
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
        cls.cleanup_cluster()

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


if __name__ == '__main__':
    unittest.main()
