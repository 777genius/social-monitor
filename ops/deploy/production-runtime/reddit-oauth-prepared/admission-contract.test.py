"""Offline checks of the actual unrendered native admission candidate."""
import copy
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import types
import unittest

ROOT = Path(__file__).parent
stub = types.ModuleType('render_guard')
stub.decode = json.loads

def need(value, message):
    if not value:
        raise ValueError(message)

stub.need = need
sys.modules['render_guard'] = stub
spec = importlib.util.spec_from_file_location('oauth_admission', ROOT / 'current_reddit_oauth_import_admission.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def fixture():
    ids = {k: f'00000000-0000-7000-8000-{i:012d}' for i, k in enumerate(
        ('tenantId','workspaceId','interestId','sourceBindingId'), 1)}
    ids['providerKey'] = 'reddit'
    part = {'key':'a'*64,'day':'2026-12-19','planSha256':'b'*64,'selectedIds':['t3_test01']}
    manifest = {'schemaVersion':1,'mode':'reddit-oauth-prepared','datasetSha256':'c'*64,
                'eligibilityManifestSha256':'d'*64,'overridesSha256':'e'*64,'bindingConfigSha256':'f'*64,
                'scope':ids,'scanPolicy':{'id':'00000000-0000-7000-8000-000000000005','intervalSeconds':60,
                                          'freshnessSeconds':60,'retryBudget':0},'partitions':[part]}
    return {'manifestSha256':'1'*64,'manifest':manifest,'image':'sha256:'+'2'*64,
            'inputHostRoot':'/var/lib/platform/social-monitor/reddit-oauth-inputs/fixture'}


class AdmissionContract(unittest.TestCase):
    def test_unrendered_router_and_bootstrap_refuse(self):
        result = subprocess.run(['bash','-c','source "$1"; reddit_oauth_import_init ' + 'a'*64,
                                 'fixture',str(ROOT / 'router-candidate.sh')], capture_output=True,timeout=5)
        self.assertNotEqual(result.returncode, 0)
        for args in ([],['bad']*4):
            result = subprocess.run(['sh',str(ROOT / 'entrypoint.sh'),*args],capture_output=True,timeout=5)
            self.assertEqual(result.returncode,78)

    def test_no_write_is_not_a_terminal_result(self):
        router=(ROOT/'router-candidate.sh').read_text()
        self.assertNotIn('IMPORT_NO_WRITES',router)
        self.assertNotIn('reddit_oauth_seal_no_write',router)
        for function in ('reddit_oauth_seal_no_write','reddit_oauth_verify_no_write'):
            result=subprocess.run(['bash','-c','source "$1"; '+function,'fixture',str(ROOT/'receipt-verify.sh')],capture_output=True,timeout=5)
            self.assertNotEqual(result.returncode,0)

    def test_unqualified_global_lock_path_stays_closed(self):
        for function in ('reddit_oauth_receipt_verify','reddit_oauth_verify_completion'):
            result=subprocess.run(['bash','-c','source "$1"; '+function,'fixture',str(ROOT/'receipt-verify.sh')],capture_output=True,timeout=5)
            self.assertNotEqual(result.returncode,0)

    def test_seal_is_not_exposed_after_containment_changes(self):
        attempt = '20261227T010203Z-11111111-1111-1111-1111-111111111111'
        script = r"""
          source "$1"; state=/fixture; fence=fake_fence; failed=$2
          fake_fence() { [[ $failed != fence ]]; }
          role_closed() { [[ $failed != role ]]; }
          container_absent() { [[ $failed != container ]]; }
          reddit_oauth_watchdog_armed_quiet() { [[ $failed != watchdog ]]; }
          reddit_oauth_emit_checked_seal "$3" "$4"
        """
        def run(failed, seal='a'*64):
            return subprocess.run(['bash','-c',script,'fixture',str(ROOT/'receipt-verify.sh'),failed,attempt,seal],
                                  capture_output=True,text=True)
        result = run('none')
        self.assertEqual((result.returncode,result.stdout),(0,'a'*64+'\n'))
        for failed in ('fence','role','container','watchdog'):
            with self.subTest(failed=failed):
                result = run(failed)
                self.assertNotEqual(result.returncode,0)
                self.assertEqual(result.stdout,'')
        self.assertNotEqual(run('none','bad').returncode,0)

    def test_transaction_output_requires_exact_guarded_command_sequence(self):
        prefix='BEGIN\nSET\nSET\nSET\nLOCK TABLE\nLOCK TABLE\nLOCK TABLE\nDO\nDO\nCOMMIT\n'
        def parse(value,kind):
            return subprocess.run(['bash','-c','source "$1"; reddit_oauth_parse_transaction_output "$2" "$3"',
                                   'fixture',str(ROOT/'receipt-verify.sh'),value,kind],capture_output=True,text=True)
        self.assertEqual(parse(prefix+'a'*64,'seal').stdout,'a'*64+'\n')
        self.assertEqual(parse(prefix+'verified','verify').stdout,'verified\n')
        for output,kind in ((prefix+'a'*63,'seal'),(prefix+'verified\nextra','verify'),
                            (prefix.replace('LOCK TABLE\n','',1)+'verified','verify'),
                            (prefix+'verified','unknown')):
            with self.subTest(kind=kind,output=output):
                self.assertNotEqual(parse(output,kind).returncode,0)

    def test_existing_seal_output_requires_result_before_commit(self):
        prefix='BEGIN\nSET\nSET\nSET\nLOCK TABLE\nLOCK TABLE\nLOCK TABLE\nDO\nDO\n'
        def parse(value):
            return subprocess.run(['bash','-c','source "$1"; reddit_oauth_parse_existing_seal_output "$2"',
                                   'fixture',str(ROOT/'receipt-verify.sh'),value],capture_output=True,text=True)
        self.assertEqual(parse(prefix+'a'*64+'\nCOMMIT').stdout,'a'*64+'\n')
        for output in (prefix+'a'*64, prefix+'COMMIT\n'+'a'*64,
                       prefix+'a'*64+'\nROLLBACK',prefix+'a'*64+'\nCOMMIT\nextra'):
            with self.subTest(output=output):
                self.assertNotEqual(parse(output).returncode,0)

    def test_preproof_watchdog_remains_armed_and_quiet(self):
        attempt='20261227T010203Z-11111111-1111-1111-1111-111111111111'
        with tempfile.TemporaryDirectory() as tmp:
            record=Path(tmp)/'posts-once'/attempt
            record.mkdir(parents=True)
            script = r"""
              source "$1"
              state=$2; expected_timer=$3; expected_sub=$4; expected_service=$5; expected_timer_job=$6; expected_service_job=$7; attempt=$8
              systemctl() {
                case "$*" in
                  *ActiveState*timer) printf '%s\n' "$expected_timer" ;;
                  *SubState*timer) printf '%s\n' "$expected_sub" ;;
                  *ActiveState*service) printf '%s\n' "$expected_service" ;;
                  *SubState*service) printf '%s\n' dead ;;
                  *Job*timer) printf '%s\n' "$expected_timer_job" ;;
                  *Job*service) printf '%s\n' "$expected_service_job" ;;
                  *) return 1 ;;
                esac
              }
              reddit_oauth_watchdog_armed_quiet "$attempt" "$state/posts-once/$attempt"
            """
            def run(timer='active',sub='waiting',service='inactive',timer_job='0',service_job='0'):
                return subprocess.run(['bash','-c',script,'fixture',str(ROOT/'receipt-verify.sh'),tmp,
                                       timer,sub,service,timer_job,service_job,attempt],capture_output=True).returncode
            self.assertEqual(run(),0)
            for change in ({'timer':'inactive'}, {'sub':'running'}, {'service':'active'}, {'service_job':'5'}):
                self.assertNotEqual(run(**change),0)
            (record/'watchdog-fired').symlink_to(record/'missing')
            self.assertNotEqual(run(),0)

    def test_router_requires_a_real_closed_utc_day(self):
        script = 'source "$1"; today=2026-12-28; reddit_oauth_closed_day "$2"'
        env = {**os.environ, 'PATH':'/opt/homebrew/opt/coreutils/libexec/gnubin:' + os.environ['PATH']}
        def check(day):
            return subprocess.run(['bash','-c',script,'fixture',str(ROOT/'router-candidate.sh'),day],
                                  env=env,capture_output=True).returncode
        for day in ('2026-11-30', '2024-02-29', '2026-12-27'):
            self.assertEqual(check(day), 0, day)
        for day in ('2026-02-30', '2026-12-28', '2026-12-29', '20261201', '0000-01-01'):
            self.assertNotEqual(check(day), 0, day)

    def test_exact_intent_and_identity(self):
        value = fixture()
        attempt = '20261227T010203Z-11111111-1111-1111-1111-111111111111'
        fields = {'mode':module.MODE,'date':'2026-12-19','artifact':f"reddit-oauth-import-20261219-{'a'*12}-{attempt.split('-',1)[1]}",
                  'image':value['image'],'before':'1,2','watchdog':'social-posts-wd-'+attempt.split('-',1)[1],
                  'credential_deadline':'2026-12-27T01:30:00Z','import':'a'*64,'plan_sha256':'b'*64,
                  'claim_sha256':'3'*64,'manifest_sha256':'1'*64}
        module.validate_with_profile(value,fields,list(fields.items()),attempt,fields['credential_deadline'],1798416000)
        for key in ('mode','date','image','plan_sha256','manifest_sha256'):
            bad=copy.deepcopy(fields)
            bad[key]='foreign'
            with self.subTest(key=key),self.assertRaises((ValueError,KeyError)):
                module.validate_with_profile(value,bad,list(bad.items()),attempt,fields['credential_deadline'],1798416000)
        with self.assertRaises(ValueError):
            module.validate_with_profile(value,fields,list(fields.items())+[('mode',module.MODE)],attempt,fields['credential_deadline'],1798416000)
        value['manifest']['partitions'][0]['selectedIds']*=2
        with self.assertRaises(ValueError):
            module.selected(value,'a'*64)


    def test_manifest_day_must_be_a_closed_utc_calendar_day(self):
        value = fixture()
        attempt = '20261227T010203Z-11111111-1111-1111-1111-111111111111'
        fields = {'mode':module.MODE, 'date':'2026-11-30',
                  'artifact':f"reddit-oauth-import-20261130-{'a'*12}-{attempt.split('-',1)[1]}",
                  'image':value['image'], 'before':'1,2', 'watchdog':'social-posts-wd-'+attempt.split('-',1)[1],
                  'credential_deadline':'2026-12-27T01:30:00Z', 'import':'a'*64, 'plan_sha256':'b'*64,
                  'claim_sha256':'3'*64, 'manifest_sha256':'1'*64}
        value['manifest']['partitions'][0]['day'] = fields['date']
        now = 1798416000  # 2026-12-28 UTC
        module.validate_with_profile(value, fields, list(fields.items()), attempt, fields['credential_deadline'], now)
        for day in ('2026-02-30', '2026-12-28', '2026-12-29', '20261201', '2026-1-01'):
            with self.subTest(day=day), self.assertRaises(ValueError):
                value['manifest']['partitions'][0]['day'] = day
                candidate = {**fields, 'date':day, 'artifact':f"reddit-oauth-import-{day.replace('-', '')}-{'a'*12}-{attempt.split('-',1)[1]}"}
                module.validate_with_profile(value, candidate, list(candidate.items()), attempt, candidate['credential_deadline'], now)
        value['manifest']['partitions'][0]['day'] = '2026-11-30'
        with self.assertRaises(ValueError):
            module.validate_with_profile(value, {**fields, 'date':'2026-11-29'}, list(fields.items()), attempt, fields['credential_deadline'], now)

    def test_native_claim_and_durable_pin_are_exact(self):
        value=fixture()
        manifest_raw=json.dumps(value['manifest'],separators=(',',':')).encode()
        value['manifestSha256']=hashlib.sha256(manifest_raw).hexdigest()
        profile_raw=json.dumps(value,separators=(',',':')).encode()
        module.PROFILE_SHA=hashlib.sha256(profile_raw).hexdigest()
        module.FROZEN_PROFILE=value
        attempt='20261227T010203Z-11111111-1111-1111-1111-111111111111'
        key='a'*64
        claim_raw=json.dumps({'schemaVersion':1,'mode':'reddit-oauth-prepared','attemptId':attempt,
                              'manifestSha256':value['manifestSha256'],'partitionKey':key,'planSha256':'b'*64},
                             separators=(',',':')).encode()
        path=Path('/fixture/attempt')
        native=module.JOURNALS/(key+'.native-claim')
        files={module.PROFILE:profile_raw,module.MANIFEST:manifest_raw,
               path/'import-claim'/'reddit-oauth-import-claim.json':claim_raw,
               module.JOURNALS/('dataset-'+'c'*64+'.manifest-pin'):(value['manifestSha256']+'\n').encode(),
               native:f"id={attempt} plan_sha256={'b'*64} manifest_sha256={value['manifestSha256']}\n".encode()}
        custody=types.SimpleNamespace(public=lambda p:files[p])
        runtime=types.SimpleNamespace(c=custody, expected={'guard':{'collector_oid':42}}, peer=lambda sql: 'registered')
        state=f"STARTED mode={module.MODE} import={key} claim_sha256={hashlib.sha256(claim_raw).hexdigest()}".encode()
        module.open_claim(runtime,path,state,attempt)
        self.assertIn("a.writer_oid=42", runtime._reddit_oauth_claim_guard)
        self.assertIn("NOT EXISTS(SELECT 1 FROM social_monitor_oauth_receipt.commits", runtime._reddit_oauth_claim_guard)
        runtime.peer = lambda sql: 'refused'
        with self.assertRaisesRegex(ValueError, 'database admission changed'):
            module.open_claim(runtime,path,state,attempt)
        runtime.peer = lambda sql: 'registered'
        files[native]=b'changed\n'
        with self.assertRaises(ValueError):
            module.open_claim(runtime,path,state,attempt)
        files[native]=f"id={attempt} plan_sha256={'b'*64} manifest_sha256={value['manifestSha256']}\n".encode()
        files[path/'import-claim'/'reddit-oauth-import-claim.json']=b'{}'
        with self.assertRaises(ValueError):
            module.open_claim(runtime,path,state,attempt)


if __name__ == '__main__':
    unittest.main()
