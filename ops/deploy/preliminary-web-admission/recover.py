#!/usr/bin/env python3
"""Read-only reconciliation first; explicit restoration after known issuer closure."""
import argparse
import fcntl
import json
import os
from pathlib import Path
import stat
import time
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from admission import Refusal, append_basic, require, transform
from bootstrap import retarget
import frontend
from install import (FILES, active_basic_metadata, check_active_basic, check_runtime, check_target, digest, exclusive, open_pinned,
                     private_ancestry, recheck_names, run, write_files)


def private_bytes(path):
    private_ancestry(path.parent)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1
                and stat.S_IMODE(info.st_mode) == 0o600, 'recovery-private-file')
        require((path.stat().st_dev, path.stat().st_ino) == (info.st_dev, info.st_ino), 'recovery-private-file-replaced')
        data = os.read(fd, 1048577)
        require(len(data) <= 1048576, 'recovery-file-size')
        return data
    finally:
        os.close(fd)


def classify(current, original, candidate):
    require(current in (original, candidate), 'recovery-unknown-current-bytes')
    return 'original' if current == original else 'candidate'


def retained(manifest, output):
    old, new = {}, {}
    for name, (before, after) in FILES.items():
        old[name], new[name] = private_bytes(output / before), private_bytes(output / after)
        require(digest(old[name]) == manifest[name]['sha256'], 'recovery-original-pins')
    require(transform(old['config']) == new['config'], 'recovery-config-candidate')
    require(new['basic'].startswith(old['basic']), 'recovery-existing-users-preserved')
    require(append_basic(old['basic'], manifest['username'], new['basic'][len(old['basic']):]) == new['basic'], 'recovery-basic-candidate')
    require(retarget(old['entrypoint'], digest(old['basic']), digest(new['basic']),
                     digest(old['config']), digest(new['config'])) == new['entrypoint'], 'recovery-bootstrap-candidate')
    return old, new


def issuer_closed(output, phase):
    terminal = json.loads(private_bytes(output / f'{phase}-issuer-terminal.json'))
    issuer = json.loads(private_bytes(output / f'{phase}-issuer.json'))
    require(terminal.get('issuerTerminal') is True and isinstance(issuer.get('pid'), int)
            and isinstance(issuer.get('startTicks'), str), 'recovery-issuer-terminal-proof')
    require(terminal.get('effectKnownSuccessful') is True and terminal.get('timedOut') is False
            and terminal.get('interrupted') is False and terminal.get('exitCode') == 0,
            'recovery-unknown-docker-effect-readonly-only')
    require(frontend.process_start(issuer['pid']) != issuer['startTicks'], 'recovery-original-issuer-still-present')


def recover(manifest, output, restore=False, expected_current_id=None):
    check_target(manifest)
    private_ancestry(output)
    old, new = retained(manifest, output)
    lock, _ = open_pinned(manifest['lock'])
    descriptors, current = {}, {}
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        runtime_problem = None
        try:
            observed = check_runtime(manifest, same_process=False)
        except Refusal as error:
            observed, runtime_problem = None, str(error)
        states = {}
        for name in FILES:
            spec = dict(manifest[name], sha256=[digest(old[name]), digest(new[name])])
            fd, data = open_pinned(spec)
            descriptors[name], current[name] = fd, data
            states[name] = classify(data, old[name], new[name])
        requested = (output / 'activate-intent.json').exists()
        active_problem = None
        try:
            active = active_basic_metadata(manifest)
            active_state = classify(active['sha256'], digest(old['basic']), digest(new['basic']))
            require(active['stat'] == manifest['activeBasicStat'], 'recovery-active-basic-stat-changed')
        except Refusal as error:
            active, active_state, active_problem = None, 'unrecognized-or-unavailable', str(error)
        state = {'sources': states, 'frontend': observed, 'availabilityRequested': requested,
                 'activeBasic': active_state,
                 'runtimeProblem': runtime_problem, 'activeBasicProblem': active_problem,
                 'issuerTerminalRecorded': (output / 'activate-issuer-terminal.json').exists(), 'restored': False}
        if not restore:
            return state
        require(observed is not None and active is not None, 'recovery-readonly-unrecognized-frontend-or-active-users')
        require(not (output / 'restore-intent.json').exists(), 'restore-already-requested-reconcile-only')
        if requested:
            issuer_closed(output, 'activate')
            require(observed['id'] == expected_current_id, 'recovery-explicit-current-identity')
            time.sleep(.2)
            require(check_runtime(manifest, same_process=False) == observed, 'recovery-frontend-identity-not-stable')
        else:
            frontend.check_baseline(observed, manifest['frontend'], same_process=True)
            require(active_state == 'original', 'preavailability-active-basic-changed')
        prefix = frontend.compose_prefix(manifest, observed, run)
        recheck_names(manifest, descriptors, current)
        exclusive(output / 'restore-prepare-intent.json', b'{"status":"restore-retained-sources-before-validation"}\n')
        nginx = ['docker', 'exec', manifest['container'], 'nginx']
        try:
            write_files(descriptors, old)
            run(nginx + ['-t'])
            require(check_runtime(manifest, same_process=False) == observed, 'recovery-frontend-changed-before-effect')
            frontend.compose_prefix(manifest, observed, run)
            recheck_names(manifest, descriptors, old)
            require(active_basic_metadata(manifest) == active, 'recovery-active-basic-changed-before-effect')
        except BaseException:
            write_files(descriptors, current)
            run(nginx + ['-t'])
            raise
        if requested:
            frontend.force_once(manifest, output, prefix, observed, phase='restore')
            after = check_runtime(manifest, same_process=False)
            require(after['id'] != observed['id'], 'restore-recreate-identity-not-changed')
            run(nginx + ['-t'])
            check_active_basic(manifest, digest(old['basic']))
        else:
            after = observed
        exclusive(output / 'restore-receipt.json', b'{"status":"original-sources-restored-awaiting-normal-origin-verification"}\n')
        return {'sources': {name: 'original' for name in FILES}, 'frontend': after, 'restored': True}
    finally:
        for fd in [*descriptors.values(), lock]:
            os.close(fd)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--manifest', required=True)
    parser.add_argument('--output', required=True)
    parser.add_argument('--restore-originals', action='store_true')
    parser.add_argument('--expected-current-id')
    args = parser.parse_args()
    try:
        path = Path(args.manifest)
        print(json.dumps(recover(json.loads(private_bytes(path)), Path(args.output), args.restore_originals, args.expected_current_id)))
    except Refusal as error:
        print(str(error))
        raise SystemExit(1)
    except BaseException:
        print('preliminary-admission-recovery-unverified')
        raise SystemExit(1)


if __name__ == '__main__':
    main()
