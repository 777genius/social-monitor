"""Finite D5 -> 697b86 application release; rollback retains the expanded schema.

Historical November migration policy is deliberately not modified. These pins
identify inputs, not a claim that the source review or native TEST has passed.
The reviewed operator revision must pin the actual retained proof bytes.
"""
from contract import DIGEST, digest, require
from operator_config import decode, match, private_bytes, sha_bytes
import evidence as policies

BASE = 'd5e94b4264112583235b42fe2fd9fa1450b2af50'
TARGET = '697b86f55a2763362ec7de9653d8e65f960461f6'
CI_RUN = '47480215737'
CI_ATTEMPT = 1
ARTIFACT_ID = '15915727560'
DELTA = 'sha256:b7001b812be1e0533f7267f4716ddd861575f80af3b52f3470a66f229622eadc'
DELTA_PATH_COUNT = 491
PATHS_SHA256 = 'sha256:8c8016df02456c4fb3145e2946598b882cdba7624f216572ecbcfa6edb9d6740'
OLD_IMAGE = 'sha256:f4a44bf2d51cd6a241b4df9d2b6062a453c0e3b1c4fb89431a232bb6d7a5da59'
OLD_ARCHIVE = 'sha256:0a08e4f96d619b288267e54bd391921b322532a56d36b4821f16c1a42a0ad0bc'
OLD_TREE = 'c1f3419d12202d67287204b474bd50bd19d256f6'
TARGET_BINDING = {
    'sha': TARGET, 'ci_run_id': CI_RUN,
    'image_id': 'sha256:1ff8c31914dcedb0d01b24355fecf5f73b9755fb9970994151470084c29d2a34',
    'archive_sha256': 'sha256:0db9cafda398586b8265ba9fff7ef1690cd2ee4edd9320792cdab92c86104051',
}
MANIFEST_SHA256 = 'sha256:7e984cca9b8627dc6760d2b2c892a3d5dbf78d415e143c13837da36bb271c7ea'
HISTORY_BEFORE = 'sha256:e42e58f5ec2e97c48cef7aa60f97bb5e6d4bbc49b7a2c67a9b41b7036a2689ec'
HISTORY_AFTER = 'sha256:aa831df9f2a96698b4257ae18c1579a48ce72b0ec963eb190555cc1fa6dbed7a'
ROLLBACK_MODE = 'application-retain-117-schema'
SUFFIX = [
    {'name': '20261130130000_scan_attempt_failure_metadata',
     'checksum': '31867142162d18db52af155c34d10e813d078aa20ad7f7742c3d1376d048756f'},
    {'name': '20261204110000_scan_attempt_legacy_metadata_compatibility',
     'checksum': '1ea6c70ba09389da74a7fdf4bd43bcad3e99b2229743c55422e602b1e04a86f5'},
    {'name': '20261204120000_reader_preliminary_publications',
     'checksum': 'e47d8bc2dabd2edf5f1150efb85a076588314d1b19b17e6b18fe415ca2c316ab'},
    {'name': '20261204121000_reader_preliminary_publication_commands',
     'checksum': '9fc71c0d1704749d418d80e30fc8736d61220f14a07823415924f2aaddfdef77'},
]

# Filled only from the actual reviewed evidence, never a caller flag or CI label.
SOURCE_REVIEW = '/etc/social-monitor/release/d5-target-697b86f55-compatibility-review.json'
SOURCE_REVIEW_SHA256 = 'sha256:c1c6469cbe3fe023843490386f7a3df3f2aa3a98a237cdd83d7f35d6480c109b'


def selected(item):
    return isinstance(item, dict) and item.get('sha') == TARGET


def binding(item):
    require(isinstance(item, dict) and all(item.get(k) == v for k, v in TARGET_BINDING.items())
            and 'provenance' not in item, 'exact-transition-binding')
    return dict(TARGET_BINDING)


def source_review(config):
    require(match(DIGEST, SOURCE_REVIEW_SHA256), 'compatibility-unreviewed')
    raw = private_bytes(SOURCE_REVIEW)
    require(sha_bytes(raw) == SOURCE_REVIEW_SHA256, 'compatibility-unreviewed')
    config.pin(SOURCE_REVIEW, SOURCE_REVIEW_SHA256)
    value = decode(raw, 65536)
    require(value == {'version': 1, 'base': BASE, 'head': TARGET, 'delta_sha256': DELTA,
                     'paths_sha256': PATHS_SHA256, 'independent_review': True,
                     'all_shared_dependencies_reviewed': True, 'compatible': True},
            'compatibility-unreviewed')
    require(type(value['version']) is int and all(value[k] is True for k in
            ('independent_review', 'all_shared_dependencies_reviewed', 'compatible')), 'compatibility-unreviewed')
    return SOURCE_REVIEW_SHA256


def observe_delta(config, github, item):
    binding(item)
    require(config.github_binding == {'sha': TARGET, 'ci_run_id': CI_RUN}, 'backend-sensitive-files')
    require(item.get('api_revision') == BASE and item.get('worker_revision') == BASE
            and match(DIGEST, item.get('non_target_snapshot_sha256')), 'exact-transition-binding')
    require(github.main() == TARGET and github.legacy() == 'disabled_manually', 'exact-transition-stale-main')
    run = github.run(CI_RUN, TARGET)
    require(type(run.get('run_attempt')) is int and run['run_attempt'] == CI_ATTEMPT, 'exact-transition-ci')
    jobs = github.jobs(run)
    paths, checksum = github.delta(BASE, TARGET)
    require(paths == sorted(set(paths)) and len(paths) == DELTA_PATH_COUNT
            and checksum == DELTA and digest(paths) == PATHS_SHA256, 'exact-transition-delta')
    review = source_review(config)
    from exact_d5_target_runtime import qualification
    native = qualification(config)
    require(github.main() == TARGET and github.legacy() == 'disabled_manually'
            and github.run(CI_RUN, TARGET) == run and github.jobs(run) == jobs, 'exact-transition-ci-race')
    config.recheck()
    return {'schema': 'social-monitor-d5-target-delta-v1', 'base': BASE, 'target': TARGET,
            'ci_run_id': CI_RUN, 'ci_run_attempt': CI_ATTEMPT, 'delta_sha256': DELTA,
            'changed_path_count': DELTA_PATH_COUNT, 'paths_sha256': PATHS_SHA256,
            'jobs_sha256': digest(jobs), 'non_target_snapshot_sha256': item['non_target_snapshot_sha256'],
            'source_review_sha256': review, 'native_proof_sha256': native['proof_sha256'],
            'rollback_mode': ROLLBACK_MODE}


def migration_inventory(item, observed, phase, system_identifier, max_age=300):
    binding(item)
    require(phase in ('before', 'after'), 'exact-transition-phase')
    rows = item.get('migrations')
    require(isinstance(rows, list) and len(rows) == 117 and rows[-4:] == SUFFIX
            and all(isinstance(r, dict) and set(r) == {'name', 'checksum'} and isinstance(r['name'], str)
                    and match(r'[0-9a-f]{64}', r['checksum']) for r in rows)
            and [r['name'] for r in rows] == sorted(set(r['name'] for r in rows))
            and digest(rows[:113]) == HISTORY_BEFORE and digest(rows) == HISTORY_AFTER,
            'exact-transition-inventory')
    require(isinstance(observed, dict) and all(observed.get(k) == v for k, v in TARGET_BINDING.items()),
            'exact-transition-database-binding')
    return policies.database(observed, rows[:113] if phase == 'before' else rows,
                             system_identifier, max_age)


def proof(value, delta, evidence, base, target, snapshot, paths):
    """Validate the separate finite proof; no generic schema/shared-code exception."""
    from exact_d5_target_runtime import NATIVE_PROOF_SHA256
    expected = {'schema': 'social-monitor-d5-target-delta-v1', 'base': BASE, 'target': TARGET,
                'ci_run_id': CI_RUN, 'ci_run_attempt': CI_ATTEMPT, 'delta_sha256': DELTA,
                'changed_path_count': DELTA_PATH_COUNT, 'paths_sha256': PATHS_SHA256,
                'jobs_sha256': digest(evidence.get('job_observations')),
                'non_target_snapshot_sha256': snapshot, 'source_review_sha256': SOURCE_REVIEW_SHA256,
                'native_proof_sha256': NATIVE_PROOF_SHA256, 'rollback_mode': ROLLBACK_MODE}
    require(base == BASE and target == TARGET and value == expected
            and match(DIGEST, SOURCE_REVIEW_SHA256) and match(DIGEST, NATIVE_PROOF_SHA256)
            and delta.get('delta_sha256') == DELTA and paths == sorted(set(paths))
            and len(paths) == DELTA_PATH_COUNT and digest(paths) == PATHS_SHA256
            and evidence.get('ci_run_id') == CI_RUN and type(evidence.get('run_attempt')) is int
            and evidence['run_attempt'] == CI_ATTEMPT and type(value.get('ci_run_attempt')) is int
            and type(value.get('changed_path_count')) is int,
            'backend-sensitive-files')
    jobs = evidence.get('job_observations')
    from operator_github import JOBS
    require(isinstance(jobs, list) and all(isinstance(j, dict) for j in jobs)
            and len(jobs) == len(JOBS) and {j.get('name') for j in jobs} == JOBS
            and evidence.get('jobs') == [j.get('conclusion') for j in jobs]
            and all(type(j.get('run_id')) is int and str(j['run_id']) == CI_RUN
                    and type(j.get('run_attempt')) is int and j['run_attempt'] == CI_ATTEMPT
                    and j.get('conclusion') == 'success' for j in jobs), 'backend-sensitive-files')


def journal_delta(value):
    from exact_d5_target_runtime import NATIVE_PROOF_SHA256
    fields = {'schema', 'base', 'target', 'ci_run_id', 'ci_run_attempt', 'delta_sha256',
              'changed_path_count', 'paths_sha256', 'jobs_sha256', 'non_target_snapshot_sha256',
              'source_review_sha256', 'native_proof_sha256', 'rollback_mode'}
    require(isinstance(value, dict) and set(value) == fields and all(value.get(k) == v for k, v in {
        'schema': 'social-monitor-d5-target-delta-v1', 'base': BASE, 'target': TARGET,
        'ci_run_id': CI_RUN, 'ci_run_attempt': CI_ATTEMPT, 'delta_sha256': DELTA,
        'changed_path_count': DELTA_PATH_COUNT, 'paths_sha256': PATHS_SHA256,
        'source_review_sha256': SOURCE_REVIEW_SHA256, 'native_proof_sha256': NATIVE_PROOF_SHA256,
        'rollback_mode': ROLLBACK_MODE}.items()) and type(value['ci_run_attempt']) is int
        and type(value['changed_path_count']) is int and all(match(DIGEST, value[k]) for k in
            ('jobs_sha256', 'non_target_snapshot_sha256', 'source_review_sha256', 'native_proof_sha256')),
            'exact-transition-delta-binding')
