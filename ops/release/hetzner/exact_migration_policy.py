"""Exact, immutable inputs for the November migration transition.

This is an observation contract, not release or migration authority. Existing
cohort admission continues to reject schema and unreviewed shared-code changes.
"""
import hashlib
from pathlib import Path
from contract import DIGEST, RUN, SHA, digest, require
import evidence as policies
from operator_config import match, private_bytes

BASE = '353ff7c3ae605b3b1c30ece91b4f861b322c9a7b'
TARGET = 'dc618bab523e8faa6f8ab4d0c84ac91fc1f1c77e'
CI_RUN = '46187157714'
CI_ATTEMPT = 1
DELTA = 'sha256:fe5110187c68ce33928457af6929191d47516c5cd1fcf73cdce7b08c64882c25'
DELTA_PATH_COUNT = 1012
MIGRATION = '20261123103000_reader_summary_weekly_gateway_sdk_identity'
MIGRATION_SHA256 = '6fe1b808ad3446e76d22cc26a06fcd1141fc2510838b9a87bc474a1f9996238d'
MIGRATION_COUNT = 113
# This closed inventory is populated with exact non-runtime blobs; executable
# files are compared to root-owned installed bytes, avoiding self-reference.
CONTINUATION_RUNTIME = frozenset('ops/release/hetzner/' + name for name in (
    'cohort_wire.py', 'cohort_controller.py', 'contract.py', 'controller.py', 'evidence.py',
    'operator_adapter.py', 'operator_github.py', 'operator-adapter',
    'exact_migration_coordinator.py', 'exact_migration_fence.py', 'exact_migration_identity.py',
    'exact_migration_journal.py', 'exact_migration_policy.py', 'exact_migration_runner.py',
    'exact_migration_wire.py', 'operator_restore.py'))
CONTINUATION_STATIC = {
    'ops/release/hetzner/host_denial_codes.json': '0a900ab5dfd6e79bd7bc0045c1df82cfb63d4425',
    'ops/release/hetzner/install.py': 'ae177e27f31e494730d4d553dd1c35bf0b26bd77',
    'ops/release/hetzner/exact_migration_coordinator_test.py': '7403d8df09fd79278e1e88b6b73f7895b6e0d8e1',
    'ops/release/hetzner/exact_migration_fence_test.py': 'c3692ca7ac386a9326a909fc26daa6601804d0a5',
    'ops/release/hetzner/exact_migration_identity_test.py': 'b48454d89398800cc4076888c005b35fea2060c7',
    'ops/release/hetzner/exact_migration_journal_test.py': '5b0bb0cd9eb06a21ccce67dc034db0382620a71a',
    'ops/release/hetzner/exact_migration_policy_test.py': '5f2a1c194370b189fe629315ad604c894cc8cc3f',
    'ops/release/hetzner/exact_migration_runner_test.py': '207ecabb8ca108fd5759ea1fb39255432f739f36',
    'ops/release/hetzner/exact_migration_wire_test.py': '7287c98e4eea5a89b22d4143e45bda6cecf5c11d',
    'ops/release/hetzner/operator_restore_test.py': '8d5c7af1a547832cafd0e0d2ce16b3a359b231d9',
    'ops/release/hetzner/operator_adapter_test.py': 'bb7088b8bd0fa1ab7069ae5a091dc2f78b6dd978',
    'ops/release/hetzner/cohort_exact_relay_test.py': '4139468a767a09d4c3473492bb6db8d879920e24',
    'ops/release/hetzner/operator_exact_migration_test.py': 'a44ad2a21ba0a7a90275931f5c5afc55a35c061c',
    'ops/release/hetzner/review_exact_migration_test.py': 'bc415b5e5da86938132fc751d30c766c409b9256',
}
INSTALL_ROOT = Path('/opt/social-monitor-release')


def check_continuation(config, github, target):
    paths, checksum = github.delta(TARGET, target, allow_empty=True)
    if target == TARGET:
        require(not paths, 'exact-transition-continuation')
        return paths, checksum
    require(set(paths) == set(CONTINUATION_RUNTIME) | set(CONTINUATION_STATIC),
            'exact-transition-continuation')
    tree = github.tree(target)
    for path in paths:
        entry = tree.get(path)
        is_wrapper = path == 'ops/release/hetzner/operator-adapter'
        require(isinstance(entry, dict) and entry.get('type') == 'blob'
                and entry.get('mode') == ('100755' if is_wrapper else '100644'),
                'exact-transition-continuation')
        if path in CONTINUATION_RUNTIME:
            local = Path('/etc/social-monitor/release/operator-adapter') if is_wrapper else INSTALL_ROOT / Path(path).name
            config.pin(str(local))
            raw = private_bytes(local)
            blob = hashlib.sha1(b'blob ' + str(len(raw)).encode() + b'\0' + raw).hexdigest()
            config.recheck()
        else:
            blob = CONTINUATION_STATIC[path]
        require(entry.get('sha') == blob, 'exact-transition-continuation')
    return paths, checksum


def observe_delta(config, github, binding):
    """Independently inspect exact current-main CI and both production bases.

    GitHub's existing observer verifies the complete required job set, exact
    attempt, repository and event; it also derives the full tree-to-tree delta.
    Repeat mutable observations before publishing this read-only result.
    """
    target, run_id = binding.get('sha'), binding.get('ci_run_id')
    require(match(SHA, target) and match(RUN, run_id)
            and (target != TARGET or run_id == CI_RUN)
            and binding.get('api_revision') == BASE and binding.get('worker_revision') == BASE
            and match(DIGEST, binding.get('non_target_snapshot_sha256')), 'exact-transition-binding')
    require(github.main() == target, 'exact-transition-stale-main')
    legacy, run = github.legacy(), github.run(run_id, target)
    attempt = run.get('run_attempt')
    require(legacy == 'disabled_manually' and type(attempt) is int and 1 <= attempt <= 1000
            and (target != TARGET or attempt == CI_ATTEMPT),
            'exact-transition-ci')
    jobs = github.jobs(run)
    paths, checksum = github.delta(BASE, TARGET)
    require(len(paths) == DELTA_PATH_COUNT and checksum == DELTA, 'exact-transition-delta')
    continuation, continuation_sha = check_continuation(config, github, target)
    full_paths, full_sha = ((paths, checksum) if target == TARGET else github.delta(BASE, target))
    require(set(full_paths) == set(paths) | set(continuation), 'exact-transition-delta')
    require(github.main() == target and github.legacy() == legacy
            and github.run(run_id, target) == run and github.jobs(run) == jobs,
            'exact-transition-ci-race')
    config.recheck()
    return {'schema': 'social-monitor-exact-transition-delta-v1',
            'base': BASE, 'target': target, 'ci_run_id': run_id, 'ci_run_attempt': attempt,
            'delta_sha256': full_sha, 'changed_path_count': len(full_paths),
            'reviewed_head': TARGET, 'reviewed_delta_sha256': DELTA,
            'continuation_sha256': continuation_sha,
            'jobs_sha256': digest(jobs),
            'non_target_snapshot_sha256': binding['non_target_snapshot_sha256']}


def migration_inventory(item, observed, phase, system_identifier, max_age=300):
    """Validate full Prisma history before or after the one allowed migration.

    `item` must be the existing controller's independently inspected immutable
    image archive metadata. The canonical history policy retains every attempt,
    rejects unresolved rows, checks timestamps and binds the real cluster.
    """
    require(isinstance(item, dict) and match(SHA, item.get('sha'))
            and match(RUN, item.get('ci_run_id'))
            and all(match(DIGEST, item.get(k)) for k in ('archive_sha256', 'image_id')),
            'exact-transition-binding')
    require(phase in ('before', 'after'), 'exact-transition-phase')
    migrations = item.get('migrations')
    require(isinstance(migrations, list) and len(migrations) == MIGRATION_COUNT
            and all(isinstance(row, dict) and set(row) == {'name', 'checksum'}
                    and isinstance(row['name'], str) and match(r'[0-9a-f]{64}', row['checksum'])
                    for row in migrations), 'exact-transition-inventory')
    names = [row['name'] for row in migrations]
    require(names == sorted(set(names)) and
            [row for row in migrations if row['name'] == MIGRATION] == [
                {'name': MIGRATION, 'checksum': MIGRATION_SHA256}], 'exact-transition-inventory')
    require(isinstance(observed, dict) and all(observed.get(k) == item[k] for k in
            ('sha', 'ci_run_id', 'archive_sha256', 'image_id')), 'exact-transition-database-binding')
    expected = migrations if phase == 'after' else [row for row in migrations if row['name'] != MIGRATION]
    return policies.database(observed, expected, system_identifier, max_age)
