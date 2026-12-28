"""Synthetic contract inputs only, never native execution/release evidence."""
import hashlib
from pathlib import Path
from contract import digest
import exact_d5_target_policy as policy
import exact_d5_target_runtime as runtime
from operator_github import JOBS

TEST_SHA = 'c' * 40
DAEMON = 'TEST-native-daemon-fixture'


def native():
    code = {'source_sha': TEST_SHA, 'runner_sha256': 'sha256:' + 'a' * 64,
            'files': {name: 'sha256:' + 'b' * 64 for name in runtime.HELPERS}}
    workers = []
    for index, stage in enumerate(('old', 'new', 'rollback'), 1):
        workers.append({'stage': stage, 'container_id': str(index) * 64,
            'image_id': policy.TARGET_BINDING['image_id'] if stage == 'new' else policy.OLD_IMAGE,
            'started_at_sha256': 'sha256:' + 'd' * 64, 'observed_pool_max': 1,
            'sessions_absent_after_exit': True, 'empty_work': True, 'bootstrap': True,
            'preliminary_empty_cleanup': stage == 'new', 'drain_marker': {
                'marker': 'social-monitor-worker-modules-drained-v1', 'signal': 'SIGTERM',
                'pid': 1, 'completed_at_ms': 1796410000000}})
    return {'schema': 'social-monitor-image-schema-TEST-local-v1',
        'old': {'sha': policy.BASE, 'source_tree': policy.OLD_TREE, 'provenance': 'hetzner-local',
                'image_id': policy.OLD_IMAGE, 'archive_sha256': policy.OLD_ARCHIVE},
        'target': {**policy.TARGET_BINDING, 'manifest_sha256': policy.MANIFEST_SHA256},
        'daemon_id': DAEMON, 'history_before': policy.HISTORY_BEFORE, 'history_after': policy.HISTORY_AFTER,
        'postgres_system_identifier': '1111111111111111111', 'postgres_major': 18,
        'cases': list(runtime.CASES), 'api_containers': [str(i) * 64 for i in (4, 5, 6)],
        'retained_backend_pid': 42, 'contention_observed': True, 'cleanup_verified': True, 'outcome': 'passed',
        'test_code': code, 'worker': {'schema': 'social-monitor-image-worker-TEST-v1',
            'test_code': {k: code[k] for k in ('source_sha', 'files')}, 'workers': workers,
            'scope': 'paused-bootstrap-and-drain', 'outcome': 'observed'}}


def migrations():
    root = Path(__file__).resolve().parents[3] / 'prisma/migrations'
    # This fixture describes a historical target, not the current branch tip.
    files = sorted(p for p in root.glob('*/migration.sql') if p.parent.name <= policy.SUFFIX[-1]['name'])
    if len(files) != 117:
        raise AssertionError(f'D5 target fixture requires 117 real migrations; found {len(files)}')
    return [{'name': p.parent.name, 'checksum': hashlib.sha256(p.read_bytes()).hexdigest()}
            for p in files]


def jobs():
    return [{'id': index, 'name': name, 'run_id': int(policy.CI_RUN),
             'run_attempt': 1, 'conclusion': 'success'} for index, name in enumerate(sorted(JOBS), 1)]


def delta(paths):
    return {'schema': 'social-monitor-d5-target-delta-v1', 'base': policy.BASE, 'target': policy.TARGET,
        'ci_run_id': policy.CI_RUN, 'ci_run_attempt': 1, 'delta_sha256': policy.DELTA,
        'changed_path_count': policy.DELTA_PATH_COUNT, 'paths_sha256': digest(paths),
        'jobs_sha256': digest(jobs()), 'non_target_snapshot_sha256': 'sha256:' + 'e' * 64,
        'source_review_sha256': 'sha256:' + 'f' * 64, 'native_proof_sha256': 'sha256:' + 'a' * 64,
        'rollback_mode': policy.ROLLBACK_MODE}
