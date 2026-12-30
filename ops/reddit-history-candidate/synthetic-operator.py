#!/usr/bin/env python3
"""Fixture-only orchestration of pinned native lock/SQL/cleanup with real synthetic PG.

This is not the production operator: container and watchdog checks are synthetic;
collector network and Prisma adapter are fixtures. Never install this program.
"""
import hashlib
import importlib.machinery
import importlib.util
import os
from pathlib import Path
import subprocess
import time

ROOT = Path('/fixture')
FENCE = Path('/snapshot/fence')
ROUTER = Path('/snapshot/router')
PINS = {
    FENCE: 'a1c49b8fe3e3daf4de49be4ca9d8dcae6beaa3f202b87a03343680f25960b8f2',
    ROUTER: '52877564ae27b32a253f842e6afc7d70c13e70740f06f09ee69550bb7eb73b1b',
}
DAY = '2026-12-19'
ARTIFACT = 'collection-reddit-20261219-00000000-0000-4000-8000-000000000001'


def run(args, **kwargs):
    return subprocess.run(args, check=True, text=True, **kwargs)


def psql(sql):
    return run(['psql', '-X', '-v', 'ON_ERROR_STOP=1', '-At', '-U', 'postgres', '-d', 'test_reddit', '-c', sql],
               capture_output=True).stdout.strip()


def probe_lock_from_new_process(expected):
    # No lock descriptor is inherited. This checks flock across distinct
    # processes using the exact hash-checked native implementation.
    code = r'''import importlib.machinery, importlib.util, os
from pathlib import Path
loader = importlib.machinery.SourceFileLoader('probe_fence', '/snapshot/fence')
spec = importlib.util.spec_from_loader(loader.name, loader)
fence = importlib.util.module_from_spec(spec); loader.exec_module(fence)
class Fixture:
    STATE = Path('/fixture/locks')
    @staticmethod
    def directory(path):
        if path != Fixture.STATE or not path.is_dir(): raise ValueError('fixture state')
    @staticmethod
    def need(condition, message):
        if not condition: raise ValueError(message)
fence.c = Fixture()
try: fd = fence.shared_lock()
except BlockingIOError: print('BLOCKED')
else:
    fence.validate_lock(fd)
    os.close(fd)
    print('ACQUIRED')
'''
    result = run(['python3', '-I', '-S', '-B', '-c', code], capture_output=True,
                 close_fds=True, timeout=10)
    if result.stdout.strip() != expected:
        raise AssertionError('separate-process native lock outcome mismatch')


def main():
    if os.geteuid() != 0 or os.environ.get('SM_FIXTURE_ONLY') != '1':
        raise RuntimeError('isolated synthetic fixture required')
    if os.environ.get('PGHOST') != '/var/run/postgresql':
        raise RuntimeError('only synthetic socket is supported')
    for path, expected in PINS.items():
        if path.is_symlink() or hashlib.sha256(path.read_bytes()).hexdigest() != expected:
            raise RuntimeError('native snapshot pin changed')
    ROOT.mkdir(mode=0o700, exist_ok=True)
    if any(ROOT.iterdir()):
        raise RuntimeError('fixture directory must be empty')
    locks = ROOT / 'locks'; locks.mkdir(mode=0o700)
    loader = importlib.machinery.SourceFileLoader('native_fence_fixture', str(FENCE))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    fence = importlib.util.module_from_spec(spec); loader.exec_module(fence)

    class FixtureContained:
        OLD = 'fixture_retired'; NEW = 'fixture_reddit'; STATE = locks
        @staticmethod
        def directory(path):
            if path != locks or not path.is_dir(): raise ValueError('fixture state')
        @staticmethod
        def need(condition, message):
            if not condition: raise ValueError(message)

    fence.c = FixtureContained()
    old_mask = os.umask(0o077)
    lock = fence.shared_lock()
    opened = False
    outsider = None
    try:
        # A second process must be refused before role/data effects.
        probe_lock_from_new_process('BLOCKED')
        fence.validate_lock(lock)
        oid_text = psql("SELECT oid FROM pg_roles WHERE rolname='fixture_reddit' AND NOT rolcanlogin AND rolvaliduntil <= now()")
        oid = int(oid_text)
        assert psql("SELECT count(*) FROM pg_namespace WHERE nspname LIKE 'capture_test_%'") == '0'
        psql(fence.mutation_sql('fixture_reddit', oid, "LOGIN VALID UNTIL '2099-01-01'"))
        opened = True
        record = ROOT / 'record'; record.mkdir(mode=0o700)
        artifact_dir = ROOT / ARTIFACT
        artifact_path = artifact_dir / f'reader-summary-clean-real-day-collection.{DAY}.v1.json'
        env = os.environ.copy()
        env.update(INGESTION_CAPTURE_TEST_DATABASE_URL='postgresql://fixture_reddit:fixture@localhost/test_reddit?host=/var/run/postgresql',
                   SYNTHETIC_REDDIT_ARTIFACT_DIR=str(artifact_dir))
        result = subprocess.run(['node', 'node_modules/jest/bin/jest.js', '--config', 'jest.config.ts', '--runInBand',
                                 '--runTestsByPath', 'scripts/lib/reddit-historical-missing-only.postgres.spec.ts',
                                 '--testNamePattern', '^persists a new fixture item through the insert-only repository and feed projection$'], env=env)
        if result.returncode != 0:
            raise RuntimeError('fixture collector failed; no success receipt')
        outsider = subprocess.Popen(['psql', '-X', '-U', 'fixture_reddit', '-d', 'test_reddit', '-c', 'SELECT pg_sleep(120)'],
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(100):
            if psql("SELECT count(*) FROM pg_stat_activity WHERE usename='fixture_reddit'") == '1': break
            time.sleep(0.05)
        else: raise RuntimeError('synthetic concurrent session did not open')
        # The fixture models production CLI's exit 1 for a partial report; this
        # is deliberately not evidence that the production entrypoint ran.
        source = ROUTER.read_text()
        renderer_path = '/app/ops/reddit-history-candidate/render-preclaim-candidate.py'
        renderer_spec = importlib.util.spec_from_file_location('fixture_renderer', renderer_path)
        renderer = importlib.util.module_from_spec(renderer_spec); renderer_spec.loader.exec_module(renderer)
        candidate = renderer.prepare_reddit_cleanup(source)
        start = candidate.index('cleanup() {\n'); end = candidate.index('\ntrap cleanup EXIT', start)
        cleanup = candidate[start:end]
        close_sql = fence.mutation_sql('fixture_reddit', oid, "NOLOGIN VALID UNTIL '2000-01-01'", terminate=True)
        script = r'''set -euo pipefail
source /app/ops/reddit-history-candidate/partial-artifact.sh
source /app/ops/reddit-history-candidate/terminal-proof.sh
reddit_candidate_load_helpers() { :; }
# Fixture-only placeholder; this does not query the scoped receipt table.
reddit_receipt_verify() { [[ "$1 $2 $3 $4" == '00000000-0000-4000-8000-000000000001 2026-12-19 1 1' ]] && printf verified; }
mode=historical-reddit; day=2026-12-19; artifact="$FIXTURE_ARTIFACT"; record="$FIXTURE_RECORD"
name=synthetic-collector; watchdog_unit=synthetic-watchdog; collector_rc=1; collector_quiesced=1; before=0,0; slot_field=
artifact_path() { printf '%s\n' "$FIXTURE_PATH"; }
valid_artifact() { [[ ${4:-} == partial ]] && reddit_best_effort_artifact "$FIXTURE_PATH" "$day"; }
revoke_role() { psql -X -v ON_ERROR_STOP=1 -At -U postgres -d test_reddit -c "$FIXTURE_CLOSE_SQL" >/dev/null; }
remove_container() { [[ $collector_quiesced == 1 ]]; }
psql_data() { psql -X -v ON_ERROR_STOP=1 -At -U postgres -d test_reddit -c "SELECT (SELECT count(*) FROM capture_test_00000000000000000000000000000001.source_items)||chr(44)||(SELECT count(*) FROM capture_test_00000000000000000000000000000001.feed_items)"; }
stop_watchdog() { :; }
''' + cleanup + '\nset +e\nfalse\ncleanup\n'
        env.update(FIXTURE_ARTIFACT=ARTIFACT, FIXTURE_RECORD=str(record), FIXTURE_PATH=str(artifact_path), FIXTURE_CLOSE_SQL=close_sql)
        run(['bash', '-c', script], env=env)
        opened = False
        outsider.wait(timeout=10)
        assert outsider.returncode != 0
        verify = 'reddit_receipt_verify() { [[ "$1 $2 $3 $4" == "00000000-0000-4000-8000-000000000001 2026-12-19 1 1" ]] && printf verified; }; source /app/ops/reddit-history-candidate/partial-artifact.sh; source /app/ops/reddit-history-candidate/terminal-proof.sh; reddit_best_effort_terminal_proof "$1" "$2" "$3" 2026-12-19'
        run(['bash', '-c', verify, '_', str(record / 'state'), str(record / 'completion-proof'), str(artifact_path)])
        assert psql("SELECT (NOT rolcanlogin AND rolvaliduntil <= now())::int FROM pg_roles WHERE rolname='fixture_reddit'") == '1'
        assert psql("SELECT count(*) FROM pg_stat_activity WHERE usename='fixture_reddit'") == '0'
        assert (record / 'state').read_text().strip().endswith('before=0,0 after=1,1')
        original = artifact_path.read_bytes()
        artifact_path.write_bytes(original + b' ')
        tampered = subprocess.run(['bash', '-c', verify, '_', str(record / 'state'), str(record / 'completion-proof'), str(artifact_path)])
        assert tampered.returncode != 0
        artifact_path.write_bytes(original)
        run(['bash', '-c', verify, '_', str(record / 'state'), str(record / 'completion-proof'), str(artifact_path)])
        print('SYNTHETIC ONLY: pinned lock/SQL, fixture provider+PG, candidate cleanup and bound proof passed')
    finally:
        try:
            if opened: psql(fence.mutation_sql('fixture_reddit', oid, "NOLOGIN VALID UNTIL '2000-01-01'", terminate=True))
            if outsider is not None and outsider.poll() is None:
                outsider.terminate(); outsider.wait(timeout=10)
        finally:
            os.close(lock); os.umask(old_mask)
    probe_lock_from_new_process('ACQUIRED')


if __name__ == '__main__': main()
