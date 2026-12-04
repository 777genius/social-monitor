"""Read the actual retained native TEST receipt for the one D5 -> T transition.

The pin belongs to reviewed root-owned operator code. No request parameter can
select a receipt, test revision, daemon, digest, or success assertion.
"""
from contract import DIGEST, digest, require
from operator_config import decode, exact, match, private_bytes, sha_bytes
import exact_d5_target_policy as transition

NATIVE_PROOF = '/etc/social-monitor/release/d5-target-image-schema-proof.json'
# Populated from the completed real run before this operator can be qualified.
NATIVE_PROOF_SHA256 = 'sha256:79a2804c28c1b07963b8d471d06bbeec9c8dcb477219d9a76bc87418d89555fa'
TEST_SOURCE_SHA = 'ba1c7c062660df640c7c49f50fde8614963deb4d'
TEST_DAEMON_ID = 'ae84be50-4949-484e-9f87-106b0129c52e'
HELPERS = {'test_image_worker_qualification.py', 'image_test_profile.py', 'operator_probe.py',
           'worker_host.py', 'operator_adapter.py', 'operator_config.py', 'contract.py',
           'image_local_archive.py', 'archive.py', 'bounds.py'}
CASES = ['old-api', 'retained-old-writer', 'metadata-transitions', 'writer-contention',
         'scoped-roles', 'new-api-and-old-image-rollback', 'paused-worker-bootstrap-and-drain']


def validate(value):
    exact(value, ('schema', 'old', 'target', 'daemon_id', 'history_before', 'history_after',
                  'postgres_system_identifier', 'postgres_major', 'cases', 'api_containers',
                  'retained_backend_pid', 'contention_observed', 'cleanup_verified', 'outcome', 'test_code', 'worker'))
    require(value['schema'] == 'social-monitor-image-schema-TEST-local-v1'
            and value['old'] == {'sha': transition.BASE, 'source_tree': transition.OLD_TREE,
                'provenance': 'hetzner-local', 'image_id': transition.OLD_IMAGE,
                'archive_sha256': transition.OLD_ARCHIVE}
            and value['target'] == {**transition.TARGET_BINDING, 'manifest_sha256': transition.MANIFEST_SHA256}
            and value['daemon_id'] == TEST_DAEMON_ID and match(r'[A-Za-z0-9:_-]{8,128}', TEST_DAEMON_ID)
            and value['history_before'] == transition.HISTORY_BEFORE
            and value['history_after'] == transition.HISTORY_AFTER
            and value['cases'] == CASES and type(value['postgres_major']) is int and value['postgres_major'] == 18
            and match(r'[1-9][0-9]{0,19}', value['postgres_system_identifier'])
            and int(value['postgres_system_identifier']) <= 2**64 - 1
            and value['postgres_system_identifier'] != '7688442011877063482'
            and type(value['retained_backend_pid']) is int and 0 < value['retained_backend_pid'] <= 2**53 - 1
            and value['contention_observed'] is True and value['cleanup_verified'] is True
            and value['outcome'] == 'passed', 'exact-transition-evidence-changed')
    code = value['test_code']
    exact(code, ('source_sha', 'runner_sha256', 'files'))
    require(code['source_sha'] == TEST_SOURCE_SHA and match(r'[0-9a-f]{40}', TEST_SOURCE_SHA)
            and match(DIGEST, code['runner_sha256']) and isinstance(code['files'], dict)
            and set(code['files']) == HELPERS and all(match(DIGEST, v) for v in code['files'].values()),
            'exact-transition-evidence-changed')
    worker = value['worker']
    exact(worker, ('schema', 'test_code', 'workers', 'scope', 'outcome'))
    require(worker['schema'] == 'social-monitor-image-worker-TEST-v1'
            and worker['scope'] == 'paused-bootstrap-and-drain' and worker['outcome'] == 'observed'
            and worker['test_code'] == {'source_sha': code['source_sha'], 'files': code['files']}
            and isinstance(worker['workers'], list) and len(worker['workers']) == 3,
            'exact-transition-evidence-changed')
    ids = value['api_containers']
    require(isinstance(ids, list) and len(ids) == 3, 'exact-transition-evidence-changed')
    ids = list(ids)
    for index, row in enumerate(worker['workers']):
        exact(row, ('stage', 'container_id', 'image_id', 'started_at_sha256', 'observed_pool_max',
                    'sessions_absent_after_exit', 'empty_work', 'bootstrap', 'drain_marker', 'preliminary_empty_cleanup'))
        marker = row['drain_marker']
        exact(marker, ('marker', 'signal', 'pid', 'completed_at_ms'))
        require(row['stage'] == ('old', 'new', 'rollback')[index]
                and row['image_id'] == (transition.TARGET_BINDING['image_id'] if index == 1 else transition.OLD_IMAGE)
                and match(DIGEST, row['started_at_sha256']) and type(row['observed_pool_max']) is int
                and row['observed_pool_max'] in (1, 2) and row['sessions_absent_after_exit'] is True
                and row['empty_work'] is True and row['bootstrap'] is True
                and row['preliminary_empty_cleanup'] is (index == 1)
                and marker['marker'] == 'social-monitor-worker-modules-drained-v1'
                and marker['signal'] == 'SIGTERM' and type(marker['pid']) is int and marker['pid'] == 1
                and type(marker['completed_at_ms']) is int and 0 < marker['completed_at_ms'] <= 2**53 - 1,
                'exact-transition-evidence-changed')
        ids.append(row['container_id'])
    require(all(match(r'[0-9a-f]{64}', v) for v in ids) and len(set(ids)) == 6, 'exact-transition-evidence-changed')
    return value


def qualification(config=None):
    require(match(DIGEST, NATIVE_PROOF_SHA256), 'exact-transition-evidence-missing')
    raw = private_bytes(NATIVE_PROOF, 65536)
    require(sha_bytes(raw) == NATIVE_PROOF_SHA256, 'exact-transition-evidence-changed')
    value = validate(decode(raw, 65536))
    if config is not None:
        config.pin(NATIVE_PROOF, NATIVE_PROOF_SHA256)
        config.recheck()
    return {'schema': 'social-monitor-d5-target-rollback-qualification-v1',
            'rollback_mode': transition.ROLLBACK_MODE, 'proof_sha256': NATIVE_PROOF_SHA256,
            'native_receipt_sha256': digest(value), 'test_source_sha': TEST_SOURCE_SHA,
            'history_before': transition.HISTORY_BEFORE, 'history_after': transition.HISTORY_AFTER}
