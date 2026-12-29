"""Finite same-inode route-only reload. No credentials, provisioning or recreation."""
import fcntl
import json
import os
from pathlib import Path
from admission import require
from install import MACHINE_ID, digest, exclusive, open_pinned, private_ancestry, recheck_names, write_files
from preflight import pin

LOCK = '/var/lib/social-monitor-release/controller.lock'


def record(output, name, value):
    exclusive(output / name, (json.dumps(value, sort_keys=True) + '\n').encode())


def install(component, expected_sha, expected_device, expected_inode, output):
    require(os.geteuid() == 0 and Path('/etc/machine-id').read_text().strip() == MACHINE_ID, 'machine-identity')
    private_ancestry(output.parent)
    os.mkdir(output, 0o700)  # An existing attempt is never resumed/replayed.
    # Persist the attempt directory entry before any source can be changed.
    parent = os.open(output.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(parent)
    finally:
        os.close(parent)
    lock_spec, lock_bytes = pin(LOCK)
    lock, _ = open_pinned(lock_spec)
    descriptors = {}
    phase = 'preparation'
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        recheck_names({'lock': lock_spec}, {'lock': lock}, {'lock': lock_bytes})
        specs, old, new = component.prepare(expected_sha, expected_device, expected_inode)
        require(set(specs) == set(old) == set(new) and old != new, 'route-update-files')
        for name, spec in specs.items():
            fd, raw = open_pinned(spec)
            descriptors[name] = fd
            require(raw == old[name], 'route-source-changed')
            exclusive(output / ('original.' + name), raw)
            exclusive(output / ('candidate.' + name), new[name])
        manifest = {'component': component.NAME, 'sources': specs,
          'originalSha256': {k: digest(v) for k, v in old.items()},
          'candidateSha256': {k: digest(v) for k, v in new.items()}}
        record(output, 'prepared.json', manifest)
        baseline = component.identity()
        record(output, 'runtime-baseline.json', {'identitySha256': digest(baseline), 'component': component.NAME})
        component.validate_before(output)
        recheck_names(specs, descriptors, old)
        recheck_names({'lock': lock_spec}, {'lock': lock}, {'lock': lock_bytes})
        record(output, 'source-write-intent.json', {'status': 'source-write-requested', **manifest})
        phase = 'source-write-unknown'
        # A write failure/crash is explicit reconciliation, not a false rollback.
        write_files(descriptors, new)
        phase = 'pre-reload-validation'
        try:
            recheck_names(specs, descriptors, new)
            component.validate_after()
            require(component.identity() == baseline, 'route-runtime-changed')
            recheck_names(specs, descriptors, new)
            recheck_names({'lock': lock_spec}, {'lock': lock}, {'lock': lock_bytes})
        except BaseException:
            # A replacement may already have loaded the candidate. Never compensate
            # that unknown availability effect, even if our reload was not issued.
            require(component.identity() == baseline, 'route-compensation-runtime-changed')
            recheck_names(specs, descriptors, new)
            write_files(descriptors, old)
            recheck_names(specs, descriptors, old)
            require(component.identity() == baseline, 'route-post-compensation-runtime-changed')
            record(output, 'restored-before-reload.json', {'status': 'exact-originals-restored-no-reload'})
            raise
        record(output, 'reload-intent.json', {'status': 'one-normal-reload-requested', 'component': component.NAME})
        phase = 'reload-unknown'
        component.reload()
        require(component.identity() == baseline, 'route-post-reload-runtime-changed')
        recheck_names(specs, descriptors, new)
        record(output, 'receipt.json', {'status': 'component-reloaded-awaiting-normal-origin-verification',
          'component': component.NAME, 'runtimeIdentitySha256': digest(baseline), 'bothComponentsAdmitted': False})
        phase = 'component-terminal'
    except BaseException:
        # Safe phase only. Intent/backups remain authoritative, no retry/rollback after reload.
        record(output, 'failure.json', {'status': 'unverified-reconcile-only', 'phase': phase})
        raise
    finally:
        for fd in [*descriptors.values(), lock]:
            os.close(fd)


def reconcile(output):
    """Private read-only classification, never restoration/reload or replay permission."""
    require(os.geteuid() == 0 and Path('/etc/machine-id').read_text().strip() == MACHINE_ID, 'machine-identity')
    private_ancestry(output)
    lock_spec, _ = pin(LOCK)
    lock, _ = open_pinned(lock_spec)
    descriptors = []
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        def retained(name):
            spec, raw = pin(output / name)
            require(spec['mode'] == 0o600, 'route-retained-mode')
            return raw
        manifest = json.loads(retained('prepared.json'))
        states = {}
        for name, source in manifest['sources'].items():
            old, new = retained('original.' + name), retained('candidate.' + name)
            require(digest(old) == manifest['originalSha256'][name] and digest(new) == manifest['candidateSha256'][name], 'route-backup-pin')
            spec, raw = pin(source['path'])
            require(spec['identity'] == source['identity'] and spec['mode'] == source['mode'], 'route-source-identity')
            fd, checked = open_pinned(spec)
            descriptors.append(fd)
            require(raw == checked, 'route-reconcile-race')
            states[name] = 'original' if raw == old else 'candidate' if raw == new else 'partial-unknown' if old.startswith(raw) or new.startswith(raw) else 'drift-unknown'
        return {'status': 'READ_ONLY_RECONCILIATION_NO_REPLAY', 'sourceStates': states,
          'reloadIntentPresent': (output / 'reload-intent.json').exists(), 'effects': False}
    finally:
        for fd in [*descriptors, lock]:os.close(fd)
