#!/usr/bin/env python3
"""Check a host-policy patch and synthetic outage decisions in a temporary fixture."""
import copy
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

BEFORE = 'd3a1b10016bef13d510037c3e833ca018755dd1dfa77d937724691ec9021ae01'
AFTER = 'b9ad052a8a0ccd00faffb8cf8b47b9b9dcadc6d641b92262e6cfe214a5f9f8ae'
PATCH = Path(__file__).with_name('20261130-provider-outage-policy.patch').resolve()
REL = 'usr/local/sbin/social-monitor-posts-provider-policy.sh'
PROVIDERS = ('github-trending-page', 'hacker-news', 'rss', 'reddit', 'x-twitter')
KINDS = ('unavailable', 'unknown', 'rate_limited', 'auth_failed', 'invalid_query')


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    if not __debug__:
        raise SystemExit('Python assertions must be enabled for policy verification')
    if len(sys.argv) != 2:
        raise SystemExit(f'usage: {sys.argv[0]} EXACT_PREIMAGE')
    source = Path(sys.argv[1])
    if source.is_symlink() or not source.is_file():
        raise SystemExit('preimage mismatch')
    with tempfile.TemporaryDirectory(prefix='provider-outage-test-') as name:
        root = Path(name)
        # Verify the private snapshot that will actually be sourced. Never
        # copy the external input a second time after checking its digest.
        original = root / 'original.sh'
        shutil.copyfile(source, original)
        if sha(original) != BEFORE:
            raise SystemExit('preimage mismatch')
        candidate = root / REL
        candidate.parent.mkdir(parents=True)
        shutil.copyfile(original, candidate)
        subprocess.run(['patch', '--batch', '--fuzz=0', '-p1', '-i', str(PATCH)],
                       cwd=root, check=True, stdout=subprocess.DEVNULL)
        if sha(candidate) != AFTER:
            raise SystemExit('postimage mismatch')
        base = {
            'schemaVersion': 1, 'artifactFormat': 'reader-summary-clean-real-day-collection-v1',
            'generatedBy': 'npm run run:reader-summary-clean-real-day-collection',
            'run': {'collectionDate': '2026-11-30'}, 'blockingPassed': False,
            'model': {'liveNetwork': True}, 'inputs': {'providerKeys': list(PROVIDERS)},
            'qualityGates': {'everyRequestedProviderSucceeded': False},
            'scans': [{'providerKey': p, 'status': 'succeeded'} for p in PROVIDERS],
        }
        # Unavailable failures may have no retained-window count; partial_report
        # separately exercises the positive-count evidence required for partial coverage.
        def report(provider, kind):
            value = copy.deepcopy(base)
            scan = next(row for row in value['scans'] if row['providerKey'] == provider)
            scan.update(status='failed', acquisitionMode='live_collection', fetched=0,
                        inserted=0, projected=0, skippedDuplicates=0,
                        observability={'failureKind': kind, 'coverageState': 'unavailable',
                                       'acceptedItemCount': 0, 'insertedItemCount': 0})
            return value

        def partial_report(failed_providers, kind='rate_limited'):
            value = copy.deepcopy(base)
            value['targetWindow'] = {
                'providerCounts': {provider: 1 for provider in PROVIDERS},
            }
            for scan in value['scans']:
                if scan['providerKey'] in failed_providers:
                    scan.update(status='failed', acquisitionMode='live_collection', fetched=0,
                                inserted=0, projected=0, skippedDuplicates=0,
                                observability={'failureKind': kind, 'coverageState': 'partial',
                                               'acceptedItemCount': 0, 'insertedItemCount': 0})
            return value

        artifact = root / 'report.json'
        def accepted(policy, data, mode='current-slot', day='2026-11-30'):
            artifact.write_text(json.dumps(data))
            command = 'source "$1" && partial_artifact "$2" "$3" "$4"'
            return subprocess.run(['bash', '-c', command, '_', str(policy), str(artifact), day, mode],
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0
        checks = 0
        for provider in PROVIDERS:
            for kind in KINDS:
                data = report(provider, kind)
                assert accepted(candidate, data), (provider, kind)
                assert accepted(original, data) == (kind in ('unavailable', 'unknown')), (provider, kind)
                checks += 2
        for provider in PROVIDERS:
            for kind in KINDS:
                data = partial_report((provider,), kind)
                assert accepted(candidate, data), ('partial', provider, kind)
                assert accepted(original, data) == (kind in ('unavailable', 'unknown')), ('partial', provider, kind)
                checks += 2
        two_failed = partial_report(('x-twitter', 'reddit'))
        next(row for row in two_failed['scans'] if row['providerKey'] == 'reddit')['observability']['failureKind'] = 'auth_failed'
        assert accepted(candidate, two_failed), 'mixed rate-limit and auth failures with three successes'
        checks += 1
        three_failed = partial_report(('x-twitter', 'reddit', 'rss'))
        assert not accepted(candidate, three_failed), 'three failed providers with two successes'
        checks += 1
        two_failed_one_skipped = partial_report(('x-twitter', 'reddit'))
        next(row for row in two_failed_one_skipped['scans'] if row['providerKey'] == 'rss')['status'] = 'skipped'
        assert not accepted(candidate, two_failed_one_skipped), 'fewer than three successful providers'
        checks += 1
        missing_window_evidence = partial_report(('x-twitter',))
        missing_window_evidence['targetWindow']['providerCounts']['x-twitter'] = 0
        assert not accepted(candidate, missing_window_evidence), 'failed provider without retained window evidence'
        checks += 1
        fractional_window_evidence = partial_report(('x-twitter',))
        fractional_window_evidence['targetWindow']['providerCounts']['x-twitter'] = 0.5
        assert not accepted(candidate, fractional_window_evidence), 'fractional retained window evidence'
        checks += 1
        data = partial_report(('x-twitter',), 'rate_limited')
        for field in ('fetched', 'inserted', 'projected', 'skippedDuplicates'):
            altered = copy.deepcopy(data)
            next(row for row in altered['scans'] if row['providerKey'] == 'x-twitter')[field] = 1
            assert not accepted(candidate, altered), field
            checks += 1
        for field in ('acceptedItemCount', 'insertedItemCount'):
            altered = copy.deepcopy(data)
            next(row for row in altered['scans'] if row['providerKey'] == 'x-twitter')['observability'][field] = 1
            assert not accepted(candidate, altered), field
            checks += 1
        for kind in ('bogus', '', None, 123, [], {}):
            assert not accepted(candidate, partial_report(('x-twitter',), kind)), str(kind)
            checks += 1
        altered = copy.deepcopy(data)
        altered['blockingPassed'] = True
        assert not accepted(candidate, altered)
        assert not accepted(candidate, data, day='2026-11-29')
        assert not accepted(candidate, data, mode='historical-reddit-x')
        checks += 3
        subprocess.run(['patch', '--reverse', '--batch', '--fuzz=0', '-p1', '-i', str(PATCH)],
                       cwd=root, check=True, stdout=subprocess.DEVNULL)
        if sha(candidate) != BEFORE:
            raise SystemExit('reverse mismatch')
        print(f'PATCH_AND_SYNTHETIC_POLICY_CHECKS_PASSED={checks}')


if __name__ == '__main__':
    main()
