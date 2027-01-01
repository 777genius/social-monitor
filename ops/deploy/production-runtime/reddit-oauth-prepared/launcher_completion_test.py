"""Exercise the actual launcher/cleanup functions with disposable local records.

Role, container, receipt and watchdog callbacks are fixture stubs; this does not
qualify Docker, systemd, root custody or a production operator.
"""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
HELPER = HERE / 'launcher-completion.sh'
ROUTER = HERE / 'router-candidate.sh'
ID = '20261230T120000Z-00000000-0000-4000-8000-000000000001'
DAY = '2026-12-19'
KEY, PLAN, CLAIM, MANIFEST = ('a'*64, 'b'*64, 'c'*64, 'd'*64)
IMAGE = 'sha256:' + 'e'*64
CONTAINER = 'f'*64
ARTIFACT = f'reddit-oauth-import-20261219-{KEY[:12]}-{ID.split("-",1)[1]}'
START = (f'STARTED mode=import-reddit-oauth-prepared date={DAY} artifact={ARTIFACT} image={IMAGE} '
         f'before=1,1 watchdog=social-posts-wd-{ID.split("-",1)[1]} credential_deadline=2026-12-30T12:30:00Z '
         f'import={KEY} plan_sha256={PLAN} claim_sha256={CLAIM} manifest_sha256={MANIFEST}\n')


def run(script, record, **values):
    fake_bin = values.pop('FAKE_DOCKER_DIR', '')
    env = {**os.environ, 'PATH': fake_bin + ':/opt/homebrew/opt/coreutils/libexec/gnubin:' + os.environ['PATH'],
           'RECORD': str(record), 'ID': ID, 'DAY': DAY, 'KEY': KEY, 'PLAN': PLAN,
           'CLAIM': CLAIM, 'MANIFEST': MANIFEST, 'IMAGE': IMAGE, 'ARTIFACT': ARTIFACT, 'CONTAINER': CONTAINER, **values}
    return subprocess.run(['bash', '-c', script, '_', str(HELPER), str(ROUTER)], env=env, capture_output=True, text=True, timeout=15)


# Only root-ownership is stubbed for a non-root local fixture. Mode/link, actual
# writes, child wait, hashes and sync are real; production custody is not proven.
STAT_FIXTURE = '''stat() { local out; out=$(command stat "$@") || return;
case "$out" in "$(id -u):600:1") printf '0:600:1' ;; "$(id -u):$(id -g):600:1") printf '0:0:600:1' ;;
"$(id -u):$(id -g):700") printf '0:0:700' ;; *) printf '%s' "$out" ;; esac; }; '''
VALIDATE = 'reddit_oauth_launcher_completion_valid "$RECORD" "$ID" "$DAY" "$KEY" "$PLAN" "$CLAIM" "$MANIFEST" "$IMAGE"'


class LauncherTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='TEST-oauth-launcher-')
        self.addCleanup(self.tmp.cleanup)
        self.record = Path(self.tmp.name)
        (self.record/'state').write_text(START)
        (self.record/'state').chmod(0o600)
        docker = self.record/'docker'
        docker.write_text('#!/bin/sh\ncase "$1" in inspect) printf "%s exited %s\\n" "$CONTAINER" "$FAKE_STATUS" ;; logs) printf "fixture logs\\n" ;; *) exit 2 ;; esac\n')
        docker.chmod(0o700)
        self.fake_bin = str(self.record)

    def launch(self, code, *, claim=CLAIM, wait_rc=0, inspect_status=None):
        script = STAT_FIXTURE + 'source "$1"; sha=$(reddit_oauth_launcher_bind_start "$RECORD" "$ID") || exit 91; '
        script += 'reddit_oauth_launcher_create_ack "$RECORD" "$ID" "$sha" "$CONTAINER" || exit 92; '
        script += 'reddit_oauth_launcher_start_ack "$RECORD" "$ID" "$sha" "$CONTAINER" || exit 93; '
        script += '(umask 077; printf \'%s\\n\' "$CHILD_EXIT" > "$RECORD/launcher-wait-output"; exit "$WAIT_RC") & child=$!; '
        script += 'set +e; collector_rc=125; collector_quiesced=0; '
        script += 'reddit_oauth_launcher_wait "$RECORD" "$ID" "$sha" "$child" "$CONTAINER"; '
        script += 'printf "wait=%s rc=%s quiesced=%s\\n" "$?" "$collector_rc" "$collector_quiesced"'
        return run(script, self.record, CHILD_EXIT=str(code), WAIT_RC=str(wait_rc), CLAIM=claim,
                   FAKE_STATUS=str(code if inspect_status is None else inspect_status), FAKE_DOCKER_DIR=self.fake_bin)

    def test_recovery_init_selects_one_custodied_target(self):
        posts=self.record/'posts-once';posts.mkdir()
        target=posts/ID;target.mkdir()
        path=target/'state'
        script = STAT_FIXTURE + 'source "$2"; reddit_oauth_modules_load() { :; }; state=$RECORD; today=2026-12-30; '
        script += 'reddit_oauth_recovery_init "$ID" && printf "%s %s %s\\n" "$reddit_oauth_recovery_id" "$reddit_oauth_recovery_seen" "$day"'
        for status in ('STARTED','FAILED_POSSIBLE_WRITES','IMPORT_COMPLETED'):
            path.write_text(f'{status} mode=import-reddit-oauth-prepared date={DAY}\n');path.chmod(0o600)
            result=run(script,self.record)
            self.assertEqual(result.returncode,0,result.stderr)
            self.assertEqual(result.stdout.strip(),f'{ID} 0 {DAY}')
        for line in ('UNKNOWN mode=import-reddit-oauth-prepared date=2026-12-19\n',
                     'STARTED mode=current date=2026-12-19\n',
                     'STARTED mode=import-reddit-oauth-prepared date=2026-12-30\n',
                     'STARTED mode=import-reddit-oauth-prepared date=2026-12-19\nextra\n',
                     'STARTED\n'):
            path.write_text(line);path.chmod(0o600)
            self.assertNotEqual(run(script,self.record).returncode,0)
        path.unlink();path.symlink_to(target/'missing')
        self.assertNotEqual(run(script,self.record).returncode,0)

    def test_only_natural_container_status_records_completion(self):
        for code in (0, 1, 124, 125, 126, 127, 137, 143):
            with self.subTest(code=code), tempfile.TemporaryDirectory(prefix='TEST-oauth-exit-') as root:
                old = self.record
                self.record = Path(root)
                try:
                    (self.record/'state').write_text(START)
                    (self.record/'state').chmod(0o600)
                    result = self.launch(code)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    marker = self.record/'launcher-finished'
                    self.assertEqual(marker.exists(), code in (0, 1))
                    self.assertIn('quiesced=1' if code in (0, 1) else 'quiesced=0', result.stdout)
                    if marker.exists():
                        valid = run(STAT_FIXTURE + 'source "$1"; ' + VALIDATE, self.record)
                        self.assertEqual(valid.returncode, 0, valid.stderr)
                finally:
                    self.record = old

    def test_container_ack_requires_one_exact_identifier(self):
        ack = self.record/'ack'
        script = STAT_FIXTURE + 'source "$1"; reddit_oauth_read_container_id "$RECORD/ack"'
        ack.write_text(CONTAINER+'\n'); ack.chmod(0o600)
        self.assertEqual(run(script, self.record).stdout, CONTAINER)
        for text in (CONTAINER, CONTAINER+'\n\n', CONTAINER.upper()+'\n', 'bad\n'):
            ack.write_text(text)
            self.assertNotEqual(run(script, self.record).returncode, 0)
        ack.unlink(); ack.symlink_to(self.record/'state')
        self.assertNotEqual(run(script, self.record).returncode, 0)

    def test_wait_transport_failure_and_mismatched_inspect_never_prove_closure(self):
        for options in ({'wait_rc': 1}, {'inspect_status': 1}):
            with self.subTest(options=options), tempfile.TemporaryDirectory(prefix='TEST-oauth-ambiguous-') as root:
                old = self.record
                self.record = Path(root)
                try:
                    (self.record/'state').write_text(START); (self.record/'state').chmod(0o600)
                    result = self.launch(0, **options)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertIn('quiesced=0', result.stdout)
                    self.assertFalse((self.record/'launcher-finished').exists())
                finally:
                    self.record = old

    def test_missing_or_changed_marker_and_start_are_refused(self):
        self.assertEqual(self.launch(0).returncode, 0)
        check = lambda: run(STAT_FIXTURE + 'source "$1"; ' + VALIDATE, self.record).returncode
        self.assertEqual(check(), 0)
        ack = self.record/'launcher-created'; ack_bytes = ack.read_bytes(); ack.unlink()
        self.assertNotEqual(check(), 0)
        ack.write_bytes(ack_bytes); ack.chmod(0o600)
        self.assertEqual(check(), 0)
        start = self.record/'launcher-start'; original = start.read_bytes()
        start.write_bytes(original.replace(IMAGE.encode(), ('sha256:'+'f'*64).encode()))
        self.assertNotEqual(check(), 0)
        start.write_bytes(original)
        marker = self.record/'launcher-finished'; marker.write_text('truncated\n')
        self.assertNotEqual(check(), 0)
        marker.unlink()
        self.assertNotEqual(check(), 0)

    def test_recovery_resumes_after_interrupted_proof_without_replay(self):
        # The root-UID check and root ownership are replaced only in this
        # non-root fixture; role/container/receipt callbacks are also stubs.
        root = self.record
        record = root/'posts-once'/ID
        record.mkdir(parents=True, mode=0o700)
        (record/'import-claim').mkdir(mode=0o700)
        ledger = root/'reddit-oauth-qualified-journals'
        ledger.mkdir(mode=0o700)
        dataset = '9'*64
        claim = {'schemaVersion': 1, 'mode': 'reddit-oauth-prepared', 'attemptId': ID,
                 'manifestSha256': MANIFEST, 'partitionKey': KEY, 'planSha256': PLAN}
        claim_bytes = (json.dumps(claim, sort_keys=True, separators=(',', ':')) + '\n').encode()
        claim_sha = hashlib.sha256(claim_bytes).hexdigest()
        claim_file = record/'import-claim'/'reddit-oauth-import-claim.json'
        claim_file.write_bytes(claim_bytes); claim_file.chmod(0o600)
        (ledger/f'dataset-{dataset}.manifest-pin').write_text(MANIFEST+'\n')
        (ledger/f'{KEY}.native-claim').write_text(f'id={ID} plan_sha256={PLAN} manifest_sha256={MANIFEST}\n')
        for path in ledger.iterdir(): path.chmod(0o600)
        manifest = root/'manifest.json'
        manifest.write_text(json.dumps({'datasetSha256': dataset, 'partitions': [{'key': KEY, 'planSha256': PLAN, 'day': DAY}]}))
        profile = root/'profile.json'; profile.write_text(json.dumps({'image': IMAGE}))
        (record/'state').write_text(START.replace(CLAIM, claim_sha)); (record/'state').chmod(0o600)
        original_record = self.record; self.record = record
        try:
            started = self.launch(0, claim=claim_sha)
            self.assertEqual(started.returncode, 0, started.stderr)
            # Only this explicit privilege precondition is substituted locally.
            original = ROUTER.read_text()
            guard = '[[ $# == 2 && ${EUID:-$(id -u)} == 0 ]] || return 1'
            self.assertEqual(original.count(guard), 1)
            fixture_router = root/'router.sh'
            fixture_router.write_text(original.replace(guard, '[[ $# == 2 ]] || return 1'))
            script = STAT_FIXTURE + '''source "$1"; source "$2";
reddit_oauth_modules_load() { :; }; revoke_role() { :; }; remove_container() { :; };
role_closed() { :; }; container_absent() { :; }; watchdog_inactive() { [[ -f $RECORD/watchdog-stopped ]]; };
stop_watchdog() { [[ -f $RECORD/completion-proof ]] || return 1; : > "$RECORD/watchdog-stopped"; };
psql_data() { printf '%s\\n' called >> "$RECORD/close-calls"; printf closed; };
reddit_oauth_native_writer_verify() { printf verified; }; reddit_oauth_receipt_verify() { [[ ${5:-} == --existing ]] || return 1; printf '%064d' 0; };
reddit_oauth_verify_completion() {
  [[ ! -e $RECORD/refuse-verification ]] || return 1;
  if [[ -f $RECORD/watchdog-stopped ]]; then [[ $# == 5 ]] || return 1;
  else [[ $# == 6 && ${6:-} == --armed ]] || return 1; fi; printf verified;
};
sync() { if [[ ${FAIL_PROOF:-no} == yes && "$*" == *completion-proof.next* ]]; then return 1; fi; command sync "$@"; };
state=$STATE_ROOT; today=2026-12-30; reddit_oauth_manifest=$MANIFEST_PATH; reddit_oauth_manifest_sha=$MANIFEST;
reddit_oauth_profile=$PROFILE_PATH; fence=/usr/bin/true;
reddit_oauth_recover_unknown "$RECORD" "$ID"'''
            def recover(fail=False):
                env = {**os.environ, 'PATH': '/opt/homebrew/opt/coreutils/libexec/gnubin:' + os.environ['PATH'],
                       'RECORD': str(record), 'ID': ID, 'MANIFEST': MANIFEST, 'STATE_ROOT': str(root),
                       'MANIFEST_PATH': str(manifest), 'PROFILE_PATH': str(profile), 'FAIL_PROOF': 'yes' if fail else 'no'}
                return subprocess.run(['bash','-c',script,'_',str(HELPER),str(fixture_router)], env=env,
                                      capture_output=True, text=True, timeout=15)
            finished = record/'launcher-finished'; finished_bytes = finished.read_bytes(); finished.unlink()
            self.assertNotEqual(recover().returncode, 0)
            self.assertFalse((record/'watchdog-stopped').exists())
            self.assertFalse((record/'close-calls').exists())
            finished.write_bytes(finished_bytes); finished.chmod(0o600)
            first = recover(True)
            self.assertNotEqual(first.returncode, 0)
            self.assertTrue((record/'completion-proof.next').is_file())
            self.assertFalse((record/'completion-proof').exists())
            self.assertFalse((record/'watchdog-stopped').exists())
            self.assertEqual((record/'close-calls').read_text().count('called'), 1)
            resumed = recover()
            self.assertEqual(resumed.returncode, 0, resumed.stderr)
            self.assertTrue((record/'completion-proof').is_file())
            self.assertTrue((record/'watchdog-stopped').is_file())
            self.assertEqual((record/'close-calls').read_text().count('called'), 2)
            self.assertEqual(recover().returncode, 0)
            self.assertEqual((record/'close-calls').read_text().count('called'), 2,
                             'existing proof must not repeat receipt closure')
            (record/'watchdog-stopped').unlink()
            armed = recover()
            self.assertEqual(armed.returncode, 0, armed.stderr)
            self.assertTrue((record/'watchdog-stopped').is_file())
            self.assertEqual((record/'close-calls').read_text().count('called'), 2)
            status_fence = root/'status-fence'
            status_fence.write_text('#!/bin/sh\nprintf "%s\\n" "$1" >> "$STATUS_FENCE_LOG"\ncase "$1" in check-lock) exit 0 ;; admit|history-role-closed) printf "social_monitor_collection_v2\\n" ;; *) exit 1 ;; esac\n')
            status_fence.chmod(0o700)
            status_script = script.replace('fence=/usr/bin/true;', 'fence="$STATUS_FENCE";').replace('reddit_oauth_recover_unknown "$RECORD" "$ID"',
                                           'reddit_oauth_key="$KEY"; reddit_oauth_plan="$PLAN"; reddit_oauth_partition_status')
            status_env = {**os.environ, 'PATH': '/opt/homebrew/opt/coreutils/libexec/gnubin:' + os.environ['PATH'],
                          'RECORD':str(record), 'ID':ID, 'MANIFEST':MANIFEST, 'STATE_ROOT':str(root),
                          'MANIFEST_PATH':str(manifest), 'PROFILE_PATH':str(profile), 'KEY':KEY, 'PLAN':PLAN,
                          'STATUS_FENCE':str(status_fence), 'STATUS_FENCE_LOG':str(root/'status-fence.log')}
            def status():
                return subprocess.run(['bash','-c',status_script,'_',str(HELPER),str(fixture_router)],
                                      env=status_env,capture_output=True,text=True,timeout=15)
            observed = status()
            self.assertEqual((observed.returncode, observed.stdout), (0, 'COMPLETED\n'), observed.stderr)
            self.assertEqual((record/'close-calls').read_text().count('called'), 2)
            observed_commands = (root/'status-fence.log').read_text().splitlines()
            self.assertIn('admit', observed_commands)
            self.assertIn('history-role-closed', observed_commands)
            self.assertTrue(set(observed_commands) <= {'check-lock', 'admit', 'history-role-closed'})
            (record/'refuse-verification').touch()
            observed = status()
            self.assertEqual((observed.returncode, observed.stdout), (75, 'UNKNOWN\n'))
            (record/'refuse-verification').unlink()
            finished.write_text('tampered\n')
            observed = status()
            self.assertEqual((observed.returncode, observed.stdout), (75, 'UNKNOWN\n'))
            (record/'watchdog-stopped').unlink()
            self.assertNotEqual(recover().returncode, 0)
            self.assertFalse((record/'watchdog-stopped').exists())
            self.assertEqual((record/'close-calls').read_text().count('called'), 2)
        finally:
            self.record = original_record

    def test_pending_publication_refuses_symlink_and_partial_bytes(self):
        script = STAT_FIXTURE + 'source "$1"; reddit_oauth_publish_line "$RECORD" state.next state "new state"'
        target = self.record/'target'
        target.write_text('do not change\n')
        pending = self.record/'state.next'
        pending.symlink_to(target)
        self.assertNotEqual(run(script, self.record).returncode, 0)
        self.assertEqual(target.read_text(), 'do not change\n')
        pending.unlink()
        pending.write_text('partial')
        pending.chmod(0o600)
        self.assertNotEqual(run(script, self.record).returncode, 0)
        self.assertEqual(pending.read_text(), 'partial')
        self.assertEqual((self.record/'state').read_text(), START)
        pending.write_text('new state\n')
        self.assertEqual(run(script, self.record).returncode, 0)
        self.assertEqual((self.record/'state').read_text(), 'new state\n')

    def test_signal_before_wait_completion_never_publishes_marker(self):
        result = self.launch(143)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((self.record/'launcher-finished').exists())

    def test_parent_killed_while_child_runs_leaves_no_completion(self):
        script = (STAT_FIXTURE + 'source "$1"; sha=$(reddit_oauth_launcher_bind_start "$RECORD" "$ID") || exit 91; '
                  'reddit_oauth_launcher_create_ack "$RECORD" "$ID" "$sha" "$CONTAINER" || exit 92; '
                  'reddit_oauth_launcher_start_ack "$RECORD" "$ID" "$sha" "$CONTAINER" || exit 93; '
                  'sleep 2 >/dev/null 2>&1 & child=$!; echo ready; set +e; '
                  'reddit_oauth_launcher_wait "$RECORD" "$ID" "$sha" "$child" "$CONTAINER"')
        env = {**os.environ, 'PATH': '/opt/homebrew/opt/coreutils/libexec/gnubin:' + os.environ['PATH'],
               'RECORD': str(self.record), 'ID': ID, 'CONTAINER': CONTAINER}
        process = subprocess.Popen(['bash','-c',script,'_',str(HELPER)], env=env, stdout=subprocess.PIPE,
                                   stderr=subprocess.PIPE, text=True)
        try:
            self.assertEqual(process.stdout.readline().strip(), 'ready')
            process.kill()
            process.wait(timeout=5)
            self.assertFalse((self.record/'launcher-finished').exists())
        finally:
            if process.poll() is None:
                process.kill()
                process.wait(timeout=5)
            process.stdout.close()
            process.stderr.close()

    def test_killed_before_watchdog_stop_retains_durable_proof(self):
        self.assertEqual(self.launch(0).returncode, 0)
        script = STAT_FIXTURE + '''source "$1"; source "$2";
revoke_role() { :; }; remove_container() { :; }; role_closed() { :; }; container_absent() { :; };
psql_data() { printf closed; }; reddit_oauth_native_writer_verify() { printf verified; };
reddit_oauth_receipt_verify() { printf '%064d' 0; }; stop_watchdog() { kill -KILL $$; };
record=$RECORD; id=$ID; day=$DAY; image=$IMAGE; artifact=$ARTIFACT; name=fixture; watchdog_unit=fixture;
reddit_oauth_key=$KEY; reddit_oauth_plan=$PLAN; reddit_oauth_attempt_claim_sha=$CLAIM;
reddit_oauth_manifest_sha=$MANIFEST; reddit_oauth_registered=1; collector_quiesced=1;
false; reddit_oauth_import_cleanup'''
        result = run(script, self.record)
        self.assertEqual(result.returncode, -9)
        self.assertTrue((self.record/'completion-proof').is_file())
        self.assertTrue((self.record/'launcher-finished').is_file())
        self.assertFalse((self.record/'watchdog-stopped').exists())

    def test_actual_router_orders_daemon_acknowledgements_before_proof(self):
        for failure in ('none', 'create', 'start', 'wait', 'inspect', 'logs', 'bad-create', 'bad-start'):
            with self.subTest(failure=failure), tempfile.TemporaryDirectory(prefix='TEST-oauth-route-') as root_name:
                root = Path(root_name)
                (root/'posts-once').mkdir(mode=0o700)
                closure = root/'current-partial-R-closure-20261006'; closure.mkdir(mode=0o700)
                (closure/'closed-v2.receipt').write_text('{"new_name":"social_monitor_collection_v2","new_oid":42}\n')
                docker = root/'docker'
                docker.write_text('''#!/bin/sh
printf '%s\n' "$1" >> "$FAKE_LOG"
[ "$1" != "$FAKE_FAIL" ] || exit 1
if [ "$1:$FAKE_FAIL" = create:bad-create ]; then printf '%s\n\n' "$CONTAINER"; exit 0; fi
if [ "$1:$FAKE_FAIL" = start:bad-start ]; then printf '%064d\n' 0; exit 0; fi
case "$1" in create|start) printf '%s\n' "$CONTAINER" ;; wait) printf '0\n' ;;
inspect) printf '%s exited 0\n' "$CONTAINER" ;; logs) printf 'fixture\n' ;; *) exit 2 ;; esac
'''); docker.chmod(0o700)
                fence = root/'fence'
                fence.write_text('''#!/bin/sh
case "$1" in check-lock|open-attempt) exit 0 ;; admit) printf 'social_monitor_collection_v2\n' ;; *) exit 1 ;; esac
'''); fence.chmod(0o700)
                script = STAT_FIXTURE + '''set -e; umask 077; source "$1"; source "$2";
cat() { if [[ "$1" == /proc/sys/kernel/random/uuid ]]; then printf '%s\\n' "${ID#*-}"; else command cat "$@"; fi; };
revoke_role() { :; }; remove_container() { :; }; role_closed() { :; }; container_absent() { :; };
reddit_oauth_reserve_native_claim() { :; }; reddit_oauth_write_attempt_claim() { printf '{}\\n' > "$record/import-claim/reddit-oauth-import-claim.json"; };
reddit_oauth_register_admission() { :; }; systemd-run() { :; }; systemctl() { :; };
psql_data() { if [[ "$1" == *'SELECT (SELECT count(*)'* ]]; then printf '1,1'; else printf closed; fi; };
reddit_oauth_native_writer_verify() { printf verified; }; reddit_oauth_receipt_verify() { printf '%064d' 0; };
stop_watchdog() { [[ -f $record/completion-proof ]] || return 1; : > "$record/watchdog-stopped"; }; watchdog_inactive() { :; };
state=$STATE_ROOT; fence=$FENCE; role=social_monitor_collection_v2; started=${ID%%-*}; day=$DAY;
image=$IMAGE; reddit_oauth_key=$KEY; reddit_oauth_plan=$PLAN; reddit_oauth_dataset=$DATASET;
reddit_oauth_manifest_sha=$MANIFEST; reddit_oauth_input=/fixture; reddit_oauth_entry=/fixture;
reddit_oauth_import_run'''
                result = run(script, root, STATE_ROOT=str(root), FENCE=str(fence), DATASET='9'*64,
                             FAKE_LOG=str(root/'docker.log'), FAKE_FAIL=failure, FAKE_DOCKER_DIR=str(root))
                record = root/'posts-once'/ID
                if failure == 'none':
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual((root/'docker.log').read_text().splitlines(), ['create','start','wait','inspect','logs'])
                    self.assertTrue((record/'completion-proof').is_file())
                    self.assertTrue((record/'watchdog-stopped').is_file())
                else:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertFalse((record/'launcher-finished').exists())
                    self.assertFalse((record/'completion-proof').exists())
                    self.assertFalse((record/'watchdog-stopped').exists())

    def test_cleanup_keeps_watchdog_until_durable_proof(self):
        self.assertEqual(self.launch(0).returncode, 0)
        script = STAT_FIXTURE + '''source "$1"; source "$2";
revoke_role() { :; }; remove_container() { :; }; role_closed() { :; }; container_absent() { :; };
psql_data() { printf closed; }; reddit_oauth_native_writer_verify() { printf verified; };
reddit_oauth_receipt_verify() { printf '%064d' 0; };
stop_watchdog() { [[ -f $RECORD/completion-proof ]] || return 1; : > "$RECORD/watchdog-stopped"; };
watchdog_inactive() { :; }; record=$RECORD; id=$ID; day=$DAY; image=$IMAGE; artifact=$ARTIFACT;
name=fixture; watchdog_unit=fixture; reddit_oauth_key=$KEY; reddit_oauth_plan=$PLAN;
reddit_oauth_attempt_claim_sha=$CLAIM; reddit_oauth_manifest_sha=$MANIFEST; reddit_oauth_registered=1;
collector_quiesced=1; false; reddit_oauth_import_cleanup'''
        result = run(script, self.record)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((self.record/'completion-proof').is_file())
        self.assertTrue((self.record/'watchdog-stopped').is_file())
        proof = (self.record/'completion-proof').read_text()
        self.assertIn('launcher_sha256=' + hashlib.sha256((self.record/'launcher-finished').read_bytes()).hexdigest(), proof)

    def test_watchdog_firing_during_stop_never_reports_success(self):
        self.assertEqual(self.launch(0).returncode, 0)
        script = STAT_FIXTURE + '''source "$1"; source "$2";
revoke_role() { :; }; remove_container() { :; }; role_closed() { :; }; container_absent() { :; };
psql_data() { printf closed; }; reddit_oauth_native_writer_verify() { printf verified; };
reddit_oauth_receipt_verify() { printf '%064d' 0; }; watchdog_inactive() { :; };
stop_watchdog() { : > "$RECORD/watchdog-fired"; }; record=$RECORD; id=$ID; day=$DAY;
image=$IMAGE; artifact=$ARTIFACT; name=fixture; watchdog_unit=fixture; reddit_oauth_key=$KEY;
reddit_oauth_plan=$PLAN; reddit_oauth_attempt_claim_sha=$CLAIM; reddit_oauth_manifest_sha=$MANIFEST;
reddit_oauth_registered=1; collector_quiesced=1; false; reddit_oauth_import_cleanup'''
        result = run(script, self.record)
        self.assertEqual(result.returncode, 1)
        self.assertTrue((self.record/'completion-proof').is_file())
        self.assertTrue((self.record/'watchdog-fired').exists())

    def test_cleanup_never_stops_watchdog_on_unresolved_launcher(self):
        script = STAT_FIXTURE + '''source "$1"; source "$2";
revoke_role() { :; }; remove_container() { :; }; role_closed() { :; }; container_absent() { :; };
stop_watchdog() { : > "$RECORD/watchdog-stopped"; }; psql_data() { printf closed; };
reddit_oauth_native_writer_verify() { printf verified; }; reddit_oauth_receipt_verify() { printf '%064d' 0; };
record=$RECORD; id=$ID; day=$DAY; image=$IMAGE; artifact=$ARTIFACT; name=fixture; watchdog_unit=fixture;
reddit_oauth_key=$KEY; reddit_oauth_plan=$PLAN; reddit_oauth_attempt_claim_sha=$CLAIM;
reddit_oauth_manifest_sha=$MANIFEST; reddit_oauth_registered=1; collector_quiesced=0;
false; reddit_oauth_import_cleanup'''
        result = run(script, self.record)
        self.assertEqual(result.returncode, 1)
        self.assertFalse((self.record/'completion-proof').exists())
        self.assertFalse((self.record/'watchdog-stopped').exists())
        self.assertTrue((self.record/'state').read_text().startswith('FAILED_POSSIBLE_WRITES '))


if __name__ == '__main__':
    unittest.main()
