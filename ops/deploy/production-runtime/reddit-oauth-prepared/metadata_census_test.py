"""Real disposable PG17/18 catalog regression; never uses production data."""
import importlib.util
import copy
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
BIN = Path(os.environ.get('TEST_POSTGRES_BIN', '/opt/homebrew/opt/postgresql@17/bin'))
spec = importlib.util.spec_from_file_location('metadata_census', HERE / 'metadata_census.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
installer_spec = importlib.util.spec_from_file_location('native_baseline_installer', HERE / 'native_baseline_installer.py')
installer = importlib.util.module_from_spec(installer_spec)
installer_spec.loader.exec_module(installer)


class CensusTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not (BIN / 'initdb').is_file():
            if 'TEST_POSTGRES_BIN' in os.environ:
                raise RuntimeError('configured TEST_POSTGRES_BIN unavailable')
            raise unittest.SkipTest('local PostgreSQL test binaries unavailable')
        expected = os.environ.get('TEST_POSTGRES_MAJOR')
        if expected is not None and expected not in {'17', '18'}:
            raise RuntimeError('unexpected PostgreSQL test major')
        cls.tmp = tempfile.mkdtemp(prefix='TEST-oauth-census-')
        cls.addClassCleanup(shutil.rmtree, cls.tmp)
        cls.root = Path(cls.tmp)
        cls.data = cls.root / 'data'
        subprocess.run([str(BIN/'initdb'), '-D', str(cls.data), '-A', 'trust', '--no-locale'], check=True, capture_output=True)
        subprocess.run([str(BIN/'pg_ctl'), '-D', str(cls.data), '-o', f"-c listen_addresses='' -k {cls.root} -p 55498", '-l', str(cls.root/'log'), 'start'], check=True, capture_output=True)
        cls.addClassCleanup(subprocess.run, [str(BIN/'pg_ctl'), '-D', str(cls.data), 'stop', '-m', 'fast'], check=True, capture_output=True)
        cls.psql("""CREATE ROLE social_monitor_collection_v2 NOLOGIN VALID UNTIL '2019-01-01 00:00:00+00';
          CREATE ROLE unrelated_collector NOLOGIN VALID UNTIL '2019-01-01 00:00:00+00';
          CREATE TABLE public.source_items(id uuid primary key,tenant_id uuid,workspace_id uuid,provider_key text,source_binding_id uuid,provider_item_id text,published_at timestamptz);
          CREATE TABLE public.feed_items(id uuid primary key,tenant_id uuid,workspace_id uuid,provider_key text,source_binding_id uuid,interest_id uuid,source_item_id uuid,published_at timestamptz);
          CREATE TABLE public.feed_signal_baseline_samples(id uuid primary key,tenant_id uuid,workspace_id uuid,provider_key text,interest_id uuid,feed_item_id uuid);
          CREATE FUNCTION public.test_definer() RETURNS int LANGUAGE sql SECURITY DEFINER AS 'SELECT 1';
          REVOKE ALL ON FUNCTION public.test_definer() FROM PUBLIC;
          CREATE FUNCTION public.public_definer() RETURNS int LANGUAGE sql SECURITY DEFINER AS 'SELECT 2';""")
        cls.before = cls.census()
        if cls.before['server_major'] not in (17, 18) or (expected and cls.before['server_major'] != int(expected)):
            raise RuntimeError('PostgreSQL test major mismatch')
        transaction = installer.receipt_transaction((HERE/'receipt-candidate.sql').read_bytes(),
                                                    (HERE/'metadata-census.sql').read_bytes(), cls.before, module)
        cls.psql("ALTER ROLE unrelated_collector VALID UNTIL '2020-01-01 00:00:00+00'")
        try:
            try:
                cls.psql(transaction)
            except subprocess.CalledProcessError:
                pass
            else:
                raise AssertionError('migration accepted changed catalog')
            if cls.psql("SELECT count(*) FROM pg_roles WHERE rolname='social_monitor_oauth_receipt_owner'").strip() != '0':
                raise AssertionError('rejected migration created receipt owner')
        finally:
            cls.psql("ALTER ROLE unrelated_collector VALID UNTIL '2019-01-01 00:00:00+00'")
        cls.psql(transaction)
        cls.good = cls.census()
        cls.identity = {k:cls.before[k] for k in ('version','server_major','database','database_oid','system_identifier','session_user')}
        cls.baseline = module._digest(cls.before)

    @classmethod
    def psql(cls, sql):
        result = subprocess.run([str(BIN/'psql'),'-X','-qAt','-v','ON_ERROR_STOP=1', '-h',str(cls.root),'-p','55498','-d','postgres'],
                                input=sql, text=True, capture_output=True, check=True)
        return result.stdout

    @classmethod
    def census(cls):
        return json.loads(cls.psql((HERE/'metadata-census.sql').read_text()))

    def verify(self, after):
        return module.verify_receipt_census(self.before, after, expected_baseline_sha256=self.baseline,
                                            expected_identity=self.identity)

    def test_composition_executes_the_census_expression(self):
        q_path = HERE.parents[3] / '.operator-input/host-source/current-postrename-observer-coherent-query-20261004.sql'
        census = (HERE/'metadata-census.sql').read_bytes()
        expression = census.split(b'SELECT ', 1)[1].rsplit(b'::text;\nCOMMIT;\n', 1)[0]
        observed = json.loads(self.psql('SELECT (' + expression.decode() + ')::text;'))
        self.assertEqual(observed['server_major'], self.before['server_major'])
        with self.assertRaises(ValueError):
            module.compose_coherent_query(b'untrusted Q', census)
        if q_path.is_file():
            q = q_path.read_bytes()
            merged = module.compose_coherent_query(q, census)
            self.assertEqual(merged.count(b"'receipt_census'"), 1)
            merged_expression = merged.split(b"'receipt_census',(", 1)[1].split(b"),\n'identity'", 1)[0]
            self.assertEqual(expression, merged_expression)
            with self.assertRaises(ValueError):
                module.compose_coherent_query(q + b' ', census)
            with self.assertRaises(ValueError):
                module.compose_coherent_query(q, census + b' ')

    def test_explicit_missing_binary_fails_instead_of_skipping(self):
        env = {**os.environ, 'TEST_POSTGRES_BIN': str(self.root/'missing-bin')}
        result = subprocess.run([sys.executable, __file__], env=env, text=True, capture_output=True, timeout=15)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('configured TEST_POSTGRES_BIN unavailable', result.stderr)

    def test_unmigrated_baseline_allows_only_proven_collector_expiry(self):
        after = copy.deepcopy(self.before)
        role = next(row for row in after['roles'] if row['name'] == 'social_monitor_collection_v2')
        role['valid_until'] = '2020-01-01 00:00:00+00'
        binding = {'oid': role['oid'], 'valid_until': role['valid_until'], 'observed_epoch': 1893456000}
        verify = lambda value, proof=binding: module.verify_unmigrated_census(
            self.before, value, expected_baseline_sha256=self.baseline,
            expected_identity=self.identity, collector_binding=proof)
        self.assertTrue(verify(after))
        changed = copy.deepcopy(after)
        changed['roles'][0]['super'] = not changed['roles'][0]['super']
        with self.assertRaises(ValueError):
            verify(changed)
        with self.assertRaises(ValueError):
            verify(after, {**binding, 'observed_epoch': 1})
        changed = copy.deepcopy(after)
        changed['receipt'] = {}
        with self.assertRaises(ValueError):
            verify(changed)

    def test_collector_expiry_change_requires_exact_closed_window(self):
        self.psql("ALTER ROLE social_monitor_collection_v2 VALID UNTIL '2020-01-01 00:00:00+00'")
        try:
            after = self.census()
            with self.assertRaises(ValueError):
                self.verify(after)
            collector = next(row for row in after['roles'] if row['name'] == 'social_monitor_collection_v2')
            binding = {'oid': collector['oid'], 'valid_until': collector['valid_until'], 'observed_epoch': 1893456000}
            result = module.verify_receipt_census(self.before, after, expected_baseline_sha256=self.baseline,
                                                  expected_identity=self.identity, collector_binding=binding)
            self.assertEqual(result['status'], 'CATALOG_EVIDENCE_ONLY')
            for invalid in ({**binding, 'oid': binding['oid'] + 1},
                            {**binding, 'valid_until': '2021-01-01 00:00:00+00'},
                            {**binding, 'observed_epoch': 1}):
                with self.assertRaises(ValueError):
                    module.verify_receipt_census(self.before, after, expected_baseline_sha256=self.baseline,
                                                  expected_identity=self.identity, collector_binding=invalid)
            self.psql("ALTER ROLE unrelated_collector VALID UNTIL '2020-01-01 00:00:00+00'")
            try:
                with self.assertRaises(ValueError):
                    module.verify_receipt_census(self.before, self.census(), expected_baseline_sha256=self.baseline,
                                                  expected_identity=self.identity, collector_binding=binding)
            finally:
                self.psql("ALTER ROLE unrelated_collector VALID UNTIL '2019-01-01 00:00:00+00'")
        finally:
            self.psql("ALTER ROLE social_monitor_collection_v2 VALID UNTIL '2019-01-01 00:00:00+00'")

    def test_catalog_cas_executes_and_refuses_real_drift(self):
        self.verify(self.good)
        sql = (HERE/'metadata-census.sql').read_bytes()
        locks, guard = module.catalog_preopen_cas(sql, self.good)
        command = 'BEGIN; SET LOCAL lock_timeout=1000; ' + locks + ' DO $test$ BEGIN ' + guard + ' END $test$; COMMIT;'
        self.psql(command)
        self.psql('ALTER ROLE social_monitor_oauth_receipt_owner LOGIN')
        try:
            with self.assertRaises(subprocess.CalledProcessError):
                self.psql(command)
        finally:
            self.psql('ALTER ROLE social_monitor_oauth_receipt_owner NOLOGIN')
        self.psql(command)
        with self.assertRaises(ValueError):
            module.catalog_preopen_cas(sql + b' ', self.good)

    def test_catalog_lock_prevents_concurrent_role_change(self):
        sql = (HERE/'metadata-census.sql').read_bytes()
        locks, guard = module.catalog_preopen_cas(sql, self.good)
        command = [str(BIN/'psql'),'-X','-qAt','-v','ON_ERROR_STOP=1', '-h',str(self.root),'-p','55498','-d','postgres']
        process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            process.stdin.write('BEGIN; ' + locks + " SELECT 'locked'; SELECT pg_sleep(2); COMMIT;\n")
            process.stdin.close()
            self.assertEqual(process.stdout.readline().strip(), 'locked')
            with self.assertRaises(subprocess.CalledProcessError):
                self.psql("SET lock_timeout='150ms'; ALTER ROLE social_monitor_oauth_receipt_owner LOGIN")
            self.assertEqual(process.wait(timeout=5), 0, process.stderr.read())
            self.assertEqual(self.verify(self.census())['status'], 'CATALOG_EVIDENCE_ONLY')
        finally:
            if process.poll() is None:
                process.kill()
                process.wait(timeout=5)
            process.stdout.close()
            process.stderr.close()

    def test_q_projection_preserves_existing_rows_and_derives_exact_receipt_delta(self):
        roles = self.before['roles']
        source = {'roles': [{'oid': r['oid']} for r in roles],
                  'functions': [{'acl': [{'grantee': 0, 'privilege': 'EXECUTE'}], 'callable_by': [1]},
                                {'acl': [], 'callable_by': [2]}]}
        owner = {'reach': [{'oid': r['oid']} for r in roles],
                 'function': {'execute_routes': [{'oid': r['oid']} for r in roles],
                              'acl': [], 'callers': [3]},
                 'tables': [{'name': name, 'triggers': []} for name in ('source_items', 'feed_items')]}
        original = json.dumps([source, owner], sort_keys=True)
        projected_source, projected_owner, evidence = module.project_q_metadata(
            source, owner, self.before, self.good, expected_baseline_sha256=self.baseline,
            expected_identity=self.identity)
        self.assertEqual(json.dumps([source, owner], sort_keys=True), original)
        self.assertIn(evidence['owner_oid'], projected_source['functions'][0]['callable_by'])
        self.assertEqual(projected_source['functions'][1]['callable_by'], [2])
        self.assertEqual(projected_owner['function']['callers'], [3])
        self.assertEqual([len(t['triggers']) for t in projected_owner['tables']], [1, 1])
        self.assertEqual(projected_owner['reach'][-1]['name'], module.OWNER)
        self.psql('ALTER TABLE public.feed_items DISABLE TRIGGER social_monitor_oauth_effect')
        try:
            with self.assertRaises(ValueError):
                module.project_q_metadata(source, owner, self.before, self.census(),
                    expected_baseline_sha256=self.baseline, expected_identity=self.identity)
        finally:
            self.psql('ALTER TABLE public.feed_items ENABLE ALWAYS TRIGGER social_monitor_oauth_effect')

    def test_exact_migration_and_native_catalog_negative_cases(self):
        self.assertEqual(self.verify(self.good)['status'], 'CATALOG_EVIDENCE_ONLY')
        cases = [
            ('ALTER ROLE social_monitor_oauth_receipt_owner LOGIN',
             'ALTER ROLE social_monitor_oauth_receipt_owner NOLOGIN'),
            ('ALTER TABLE public.source_items DISABLE TRIGGER social_monitor_oauth_effect',
             'ALTER TABLE public.source_items ENABLE ALWAYS TRIGGER social_monitor_oauth_effect'),
            ('GRANT social_monitor_collection_v2 TO social_monitor_oauth_receipt_owner',
             'REVOKE social_monitor_collection_v2 FROM social_monitor_oauth_receipt_owner'),
            ('ALTER FUNCTION public.test_definer() SET search_path = public',
             'ALTER FUNCTION public.test_definer() RESET search_path'),
            ('GRANT EXECUTE ON FUNCTION public.test_definer() TO social_monitor_oauth_receipt_owner',
             'REVOKE EXECUTE ON FUNCTION public.test_definer() FROM social_monitor_oauth_receipt_owner'),
            ('CREATE TABLE social_monitor_oauth_receipt.unexpected (id integer)',
             'DROP TABLE social_monitor_oauth_receipt.unexpected'),
            ('ALTER FUNCTION social_monitor_oauth_receipt.capture() SET search_path = public',
             'ALTER FUNCTION social_monitor_oauth_receipt.capture() SET search_path = pg_catalog'),
        ]
        for mutate, restore in cases:
            with self.subTest(mutate=mutate):
                self.psql(mutate)
                try:
                    with self.assertRaises(ValueError):
                        self.verify(self.census())
                finally:
                    self.psql(restore)
        self.assertEqual(self.verify(self.census())['status'], 'CATALOG_EVIDENCE_ONLY')
        with self.assertRaises(ValueError):
            module.verify_receipt_census(self.before, self.good, expected_baseline_sha256='0'*64,
                                         expected_identity=self.identity)
        with self.assertRaises(ValueError):
            self.verify({**self.good, 'server_major': 99})


if __name__ == '__main__':
    unittest.main()
