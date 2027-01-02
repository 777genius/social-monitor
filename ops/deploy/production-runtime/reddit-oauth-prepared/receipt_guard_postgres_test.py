"""Actual PostgreSQL 18 guard/seal and lock regressions on a disposable cluster."""
import os
from pathlib import Path
import select
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

HERE = Path(__file__).resolve().parent
BIN = Path(os.environ.get('TEST_POSTGRES_BIN', '/opt/homebrew/opt/postgresql@18/bin'))
ATTEMPT = '20261227T010204Z-11111111-1111-1111-1111-111111111111'
KEY, PLAN, MANIFEST = 'c' * 64, 'b' * 64, 'a' * 64


class ReceiptGuardPostgresTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not (BIN / 'initdb').is_file():
            if 'TEST_POSTGRES_BIN' in os.environ:
                raise RuntimeError('configured PostgreSQL 18 binaries unavailable')
            raise unittest.SkipTest('local PostgreSQL 18 binaries unavailable')
        cls.root = Path(tempfile.mkdtemp(prefix='TEST-oauth-guard-'))
        cls.addClassCleanup(shutil.rmtree, cls.root)
        cls.data = cls.root / 'data'
        subprocess.run([str(BIN/'initdb'),'-D',str(cls.data),'-A','trust','--no-locale'],check=True,capture_output=True)
        subprocess.run([str(BIN/'pg_ctl'),'-D',str(cls.data),'-o',f"-c listen_addresses='' -k {cls.root} -p 55497",
                        '-l',str(cls.root/'log'),'start'],check=True,capture_output=True)
        cls.addClassCleanup(subprocess.run,[str(BIN/'pg_ctl'),'-D',str(cls.data),'stop','-m','fast'],check=True,capture_output=True)
        cls.command=[str(BIN/'psql'),'-X','-qAt','-v','ON_ERROR_STOP=1','-h',str(cls.root),'-p','55497']
        cls.psql('CREATE DATABASE test_reddit_oauth_catalog',database='postgres')
        fixture=subprocess.run([sys.executable,str(HERE/'receipt_guard_fixture.py'),'--major','18'],
                               check=True,text=True,capture_output=True).stdout
        fixture=fixture.replace('/tmp/fixture-',str(cls.root/'fixture-'))
        env={**os.environ,'PATH':str(BIN)+os.pathsep+os.environ.get('PATH',''),
             'PGHOST':str(cls.root),'PGPORT':'55497'}
        result=subprocess.run(cls.command+['-d','test_reddit_oauth_catalog'],input=fixture,text=True,
                              capture_output=True,check=True,env=env,timeout=60)
        cls.results=set(result.stdout.splitlines())

    @classmethod
    def psql(cls, sql, *, database='test_reddit_oauth_catalog', check=True, timeout=10):
        return subprocess.run(cls.command+['-d',database],input=sql,text=True,
                              capture_output=True,check=check,timeout=timeout)

    def test_guard_negative_cases_and_seal_verify_sql(self):
        self.assertTrue({'FULL_GUARD_PIN=PASS','NEGATIVE_CASES=15_PASS','ATOMIC_SEAL=PASS',
                         'PSQL_SEAL_STDOUT=PASS','PSQL_VERIFY_STDOUT=PASS','PSQL_EXISTING_SEAL_STDOUT=PASS'} <= self.results)

    def test_actual_locks_allow_unrelated_writer_but_block_selected_row_and_role_ddl(self):
        self.psql('CREATE POLICY fixture_unrelated_insert ON public.source_items '
                  'FOR INSERT TO social_monitor_collection_v2 WITH CHECK (true);')
        formatter=HERE/'receipt-verify.sh'
        prefix=subprocess.run(['bash','-c','source "$1"; reddit_oauth_atomic_transaction_prefix "$2" "$3" "$4" "$5"',
                               'fixture',str(formatter),ATTEMPT,KEY,PLAN,MANIFEST],
                              check=True,text=True,capture_output=True).stdout
        holder=subprocess.Popen(self.command+['-d','test_reddit_oauth_catalog'],stdin=subprocess.PIPE,
                                stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,bufsize=1)
        try:
            holder.stdin.write(prefix+"\nSELECT 'TEST_LOCK_HELD';\n")
            holder.stdin.flush()
            ready,_,_=select.select([holder.stdout],[],[],5)
            self.assertTrue(ready,'guard lock acquisition timed out')
            self.assertEqual(holder.stdout.readline().strip(),'TEST_LOCK_HELD')
            self.psql("SET lock_timeout='250ms'; SET SESSION AUTHORIZATION social_monitor_collection_v2; "
                      "INSERT INTO public.source_items(id,tenant_id,workspace_id,provider_key,provider_item_id) "
                      "VALUES('20000000-0000-7000-8000-000000000001','00000000-0000-7000-8000-000000006201',"
                      "'00000000-0000-7000-8000-000000006202','fixture','fixture:item');")
            duplicate=self.psql("SET lock_timeout='250ms'; SET SESSION AUTHORIZATION social_monitor_collection_v2; "
                "INSERT INTO public.source_items(id,tenant_id,workspace_id,source_binding_id,provider_key,provider_item_id,published_at) "
                "VALUES('20000000-0000-7000-8000-000000000002','00000000-0000-7000-8000-000000006101',"
                "'00000000-0000-7000-8000-000000006102','00000000-0000-7000-8000-000000006113',"
                "'reddit','reddit:t3_test01','2026-12-19T12:00:00Z');",check=False)
            self.assertNotEqual(duplicate.returncode,0)
            self.assertTrue('duplicate key' in duplicate.stderr or 'lock timeout' in duplicate.stderr)
            for statement in ("SELECT id FROM public.source_items WHERE id="
                              "'10000000-0000-7000-8000-000000000001' FOR UPDATE",
                              'CREATE ROLE fixture_blocked_role',
                              "INSERT INTO public.source_bindings VALUES('00000000-0000-7000-8000-000000006199',"
                              "'00000000-0000-7000-8000-000000006101','00000000-0000-7000-8000-000000006102',"
                              "'00000000-0000-7000-8000-000000006105','00000000-0000-7000-8000-000000006100','ENABLED',NULL)",
                              'UPDATE social_monitor_oauth_receipt.active_writer SET attempt_id=NULL'):
                with self.subTest(statement=statement):
                    blocked=self.psql("SET lock_timeout='250ms'; "+statement+';',check=False)
                    self.assertNotEqual(blocked.returncode,0)
                    self.assertIn('lock timeout',blocked.stderr)
            holder.stdin.write('ROLLBACK;\n')
            holder.stdin.close()
            self.assertEqual(holder.wait(timeout=5),0)
        finally:
            if holder.poll() is None:
                holder.kill()
                holder.wait(timeout=5)
            holder.stdout.close()
            holder.stderr.close()


    def test_missing_existing_seal_never_creates_one(self):
        missing='20261227T010206Z-33333333-3333-4333-8333-333333333333'
        sql=subprocess.run(['bash','-c','source "$1"; reddit_oauth_atomic_existing_seal_sql "$2" "$3" "$4" "$5" "$6" "$7"',
                            'fixture',str(HERE/'receipt-verify.sh'),"SELECT 'verified'","SELECT 'verified'",
                            missing,KEY,PLAN,MANIFEST],check=True,text=True,capture_output=True).stdout
        result=self.psql(sql,check=False)
        self.assertNotEqual(result.returncode,0)
        self.assertIn('OAuth committed seal unavailable',result.stderr)
        self.assertEqual(self.psql(f"SELECT count(*) FROM social_monitor_oauth_receipt.completions WHERE attempt_id='{missing}';").stdout.strip(),'0')

    def test_lost_postcommit_seal_is_read_without_rewriting(self):
        attempt='20261227T010207Z-44444444-4444-4444-8444-444444444444'
        key='e'*64
        self.psql(f"SELECT social_monitor_oauth_receipt.register_admission('{attempt}','{MANIFEST}','{key}','{PLAN}',"
                  "'00000000-0000-7000-8000-000000006101','00000000-0000-7000-8000-000000006102',"
                  "'00000000-0000-7000-8000-000000006105','00000000-0000-7000-8000-000000006113',"
                  "'2026-12-19',ARRAY['reddit:t3_test01']); "
                  f"INSERT INTO social_monitor_oauth_receipt.commits VALUES('{attempt}',txid_current(),1,1,0,0,0,0,now()); "
                  f"SELECT social_monitor_oauth_receipt.close_admission('{attempt}');")
        seal=(self.root/'fixture-seal.sql').read_text().replace(ATTEMPT,attempt).replace(KEY,key)
        existing=(self.root/'fixture-existing.sql').read_text().replace(ATTEMPT,attempt).replace(KEY,key)
        self.assertEqual(seal.count('COMMIT;'),1)
        self.assertNotIn('seal_completion(',existing)
        before_response=seal.split('COMMIT;',1)[0]+'COMMIT;\n'
        command=[arg.replace('-qAt','-At') for arg in self.command]+['-d','test_reddit_oauth_catalog']
        process=subprocess.Popen(command,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,bufsize=0)
        try:
            process.stdin.write(before_response.encode());process.stdin.flush()
            deadline=time.monotonic()+5;observed=b''
            while b'\nCOMMIT\n' not in observed and time.monotonic()<deadline:
                ready,_,_=select.select([process.stdout],[],[],max(0,deadline-time.monotonic()))
                if not ready: break
                chunk=os.read(process.stdout.fileno(),4096)
                if not chunk: break
                observed+=chunk
            self.assertIn(b'\nCOMMIT\n',observed,'seal COMMIT was not observed')
            process.kill();process.wait(timeout=5)
            before=self.psql(f"SELECT seal_sha256||','||xmin::text FROM social_monitor_oauth_receipt.completions WHERE attempt_id='{attempt}';").stdout.strip()
            self.assertRegex(before,r'^[a-f0-9]{64},[0-9]+$')
            recovered=self.psql(existing).stdout.strip()
            self.assertEqual(recovered,before.split(',')[0])
            after=self.psql(f"SELECT seal_sha256||','||xmin::text FROM social_monitor_oauth_receipt.completions WHERE attempt_id='{attempt}';").stdout.strip()
            self.assertEqual(after,before)
            bad=existing.replace(key,'f'*64)
            self.assertNotEqual(self.psql(bad,check=False).returncode,0)
            self.assertEqual(self.psql(f"SELECT seal_sha256||','||xmin::text FROM social_monitor_oauth_receipt.completions WHERE attempt_id='{attempt}';").stdout.strip(),before)
        finally:
            if process.poll() is None: process.kill();process.wait(timeout=5)
            process.stdin.close();process.stdout.close();process.stderr.close()

    def test_recovery_closes_once_and_rechecks_without_row_rewrite(self):
        attempt='20261227T010208Z-55555555-5555-4555-8555-555555555555'
        key='9'*64
        self.psql(f"SELECT social_monitor_oauth_receipt.register_admission('{attempt}','{MANIFEST}','{key}','{PLAN}',"
                  "'00000000-0000-7000-8000-000000006101','00000000-0000-7000-8000-000000006102',"
                  "'00000000-0000-7000-8000-000000006105','00000000-0000-7000-8000-000000006113',"
                  "'2026-12-19',ARRAY['reddit:t3_test01']);")
        def close_sql(candidate_key):
            return subprocess.run(['bash','-c','source "$1"; reddit_oauth_close_admission_sql "$2" "$3" "$4" "$5"',
                'fixture',str(HERE/'router-candidate.sh'),attempt,candidate_key,PLAN,MANIFEST],
                check=True,text=True,capture_output=True).stdout
        row="SELECT coalesce(attempt_id,'NULL')||','||xmin::text FROM social_monitor_oauth_receipt.active_writer;"
        active=self.psql(row).stdout.strip()
        self.assertTrue(active.startswith(attempt+','))
        self.assertEqual(self.psql(close_sql(key)).stdout.strip(),'closed')
        closed=self.psql(row).stdout.strip()
        self.assertTrue(closed.startswith('NULL,'));self.assertNotEqual(active,closed)
        self.assertEqual(self.psql(close_sql(key)).stdout.strip(),'closed')
        self.assertEqual(self.psql(row).stdout.strip(),closed)
        self.assertEqual(self.psql(close_sql('8'*64)).stdout.strip(),'unknown')
        self.assertEqual(self.psql(row).stdout.strip(),closed)

    def test_killed_precommit_seal_is_rolled_back(self):
        attempt='20261227T010205Z-22222222-2222-4222-8222-222222222222'
        key='d'*64
        self.psql(f"SELECT social_monitor_oauth_receipt.register_admission('{attempt}','{MANIFEST}','{key}','{PLAN}',"
                  "'00000000-0000-7000-8000-000000006101','00000000-0000-7000-8000-000000006102',"
                  "'00000000-0000-7000-8000-000000006105','00000000-0000-7000-8000-000000006113',"
                  "'2026-12-19',ARRAY['reddit:t3_test01']); "
                  f"INSERT INTO social_monitor_oauth_receipt.commits VALUES('{attempt}',txid_current(),1,1,0,0,0,0,now()); "
                  f"SELECT social_monitor_oauth_receipt.close_admission('{attempt}');")
        # Fixed true expressions isolate transaction rollback; the separate full
        # fixture exercises the actual guard and row proof before its seal.
        sql=subprocess.run(['bash','-c','source "$1"; reddit_oauth_atomic_seal_sql "$2" "$3" "$4" "$5" "$6" "$7"',
                            'fixture',str(HERE/'receipt-verify.sh'),"SELECT 'verified'","SELECT 'verified'",
                            attempt,key,PLAN,MANIFEST],check=True,text=True,capture_output=True).stdout
        self.assertEqual(sql.count('COMMIT;'),1)
        before_commit=sql.split('COMMIT;',1)[0]
        env={**os.environ,'PGAPPNAME':'TEST-oauth-seal-interrupt'}
        process=subprocess.Popen(self.command+['-d','test_reddit_oauth_catalog'],stdin=subprocess.PIPE,
                                 stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,bufsize=1,env=env)
        try:
            process.stdin.write(before_commit+"\nSELECT 'UNCOMMITTED';\n")
            process.stdin.flush()
            ready,_,_=select.select([process.stdout],[],[],5)
            self.assertTrue(ready,'uncommitted seal did not finish')
            self.assertEqual(process.stdout.readline().strip(),'UNCOMMITTED')
            process.kill();process.wait(timeout=5)
            deadline=time.monotonic()+5
            while time.monotonic()<deadline:
                count=self.psql("SELECT count(*) FROM pg_stat_activity WHERE application_name='TEST-oauth-seal-interrupt';").stdout.strip()
                if count=='0': break
                time.sleep(0.05)
            else:
                self.fail('killed seal backend did not exit')
            self.assertEqual(self.psql(f"SELECT count(*) FROM social_monitor_oauth_receipt.completions WHERE attempt_id='{attempt}';").stdout.strip(),'0')
        finally:
            if process.poll() is None:
                process.kill();process.wait(timeout=5)
            process.stdin.close();process.stdout.close();process.stderr.close()


if __name__ == '__main__':
    unittest.main()
