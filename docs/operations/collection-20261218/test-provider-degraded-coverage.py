#!/usr/bin/env python3
"""Exercise the exact production policy patch with synthetic incident-shaped reports.

Requires a local, separately captured copy of the exact root-owned host preimage.
Never modifies that preimage or contacts production.
"""
import copy
import hashlib
from itertools import combinations
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

BEFORE = '1d86ed8fbe0e296fdc5fd5c3cf00df57c2864ffd845c6df0695424baf1340359'
AFTER = '0bdcf96acec5c7b3e4eb13cdcc16114e983a8abb03f1897b86fb649a4f24bf43'
DEPENDENCIES = {
    'usr/local/sbin/social-monitor-posts-once': ('router-before.sh',
        '1ae675b99b97501800340cbd082ef319b75fd87f1764c69dc0f7815dd57ad000',
        '5b2915053a64c4f8e4a48afad9cfaf4ce673d63f98f54f5907d47817b5978223'),
    'usr/local/lib/social-monitor/current-source-guard/physical_operator_epoch.py': ('physical-before.py',
        '59f53ab035d36508a18f131d2801c263ca6a21a7ec521ca97c1c743b0e2c7b57',
        '00508828b5a4e3ac5535585996d73ac195190efda7e9c2ded753a98bb9eba7b4'),
    'usr/local/sbin/social-monitor-posts-current-authority-stage': ('stage-before',
        '2378f2b9a8a731ba9779787320908fca752298fdb0d3f2886ee87d7ba185dddc',
        'a48c60455d8e310790991939428a18dd1b690e81ea0e998b61cad0a3d1082c33'),
}
PATCH = Path(__file__).with_name('provider-degraded-coverage.patch').resolve()
PROVIDERS = ('github-trending-page', 'hacker-news', 'rss', 'reddit', 'x-twitter')


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    if not __debug__ or len(sys.argv) != 2:
        raise SystemExit('usage: python3 test-provider-degraded-coverage.py EXACT_PREIMAGE')
    source = Path(sys.argv[1])
    if source.is_symlink() or not source.is_file():
        raise SystemExit('invalid preimage')
    with tempfile.TemporaryDirectory(prefix='social-policy-fixture-') as directory:
        root = Path(directory)
        original = root / 'original.sh'
        shutil.copyfile(source, original)
        if digest(original) != BEFORE:
            raise SystemExit('preimage mismatch')
        candidate = root / 'usr/local/sbin/social-monitor-posts-provider-policy.sh'
        candidate.parent.mkdir(parents=True)
        shutil.copyfile(original, candidate)
        for relative, (filename, before, _) in DEPENDENCIES.items():
            dependency = source.parent / filename
            if dependency.is_symlink() or not dependency.is_file() or digest(dependency) != before:
                raise SystemExit(f'dependency preimage mismatch: {relative}')
            target = root / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(dependency, target)
            if digest(target) != before:
                raise SystemExit(f'dependency snapshot mismatch: {relative}')
        subprocess.run(['patch', '--batch', '--fuzz=0', '-p1', '-i', str(PATCH)],
                       cwd=root, check=True, stdout=subprocess.DEVNULL)
        if digest(candidate) != AFTER:
            raise SystemExit('postimage mismatch')
        for relative, (_, _, after) in DEPENDENCIES.items():
            if digest(root / relative) != after:
                raise SystemExit(f'dependency postimage mismatch: {relative}')
        subprocess.run(['bash', '-n', str(candidate)], check=True)
        subprocess.run(['bash', '-n', str(root / 'usr/local/sbin/social-monitor-posts-once')], check=True)
        compile((root / 'usr/local/lib/social-monitor/current-source-guard/physical_operator_epoch.py').read_text(),
                'physical_operator_epoch.py', 'exec')
        compile((root / 'usr/local/sbin/social-monitor-posts-current-authority-stage').read_text(),
                'social-monitor-posts-current-authority-stage', 'exec')
        artifact = root / 'synthetic.json'

        def accepted(policy, report):
            artifact.write_text(json.dumps(report))
            return subprocess.run(
                ['bash', '-c', 'source "$1"; partial_artifact "$2" 2026-12-18 current-slot',
                 '_', str(policy), str(artifact)], stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL, check=False).returncode == 0

        def fixture(provider):
            rows = [{'providerKey': p, 'status': 'succeeded'} for p in PROVIDERS]
            scan = next(row for row in rows if row['providerKey'] == provider)
            scan.update(status='failed', acquisitionMode='live_collection', fetched=0,
                        inserted=0, projected=0, skippedDuplicates=0,
                        observability={'failureKind': 'rate_limited', 'coverageState': 'degraded',
                                       'rateLimitEventCount': 1, 'acceptedItemCount': 0,
                                       'insertedItemCount': 0, 'slo': {'evaluatedItemCount': 79}})
            return {'schemaVersion': 1,
                    'artifactFormat': 'reader-summary-clean-real-day-collection-v1',
                    'generatedBy': 'npm run run:reader-summary-clean-real-day-collection',
                    'run': {'collectionDate': '2026-12-18'}, 'blockingPassed': False,
                    'model': {'liveNetwork': True}, 'inputs': {'providerKeys': list(PROVIDERS)},
                    'qualityGates': {'everyRequestedProviderSucceeded': False,
                                     'partialProviderCoverageIsExplicit': True},
                    'targetWindow': {'providerCounts': {provider: 79}}, 'scans': rows}

        for provider in PROVIDERS:
            report = fixture(provider)
            assert not accepted(original, report), provider
            assert accepted(candidate, report), provider
            failed = next(row for row in report['scans'] if row['providerKey'] == provider)
            for field, value in [('failureKind', 'auth_failed'), ('rateLimitEventCount', 0),
                                 ('rateLimitEventCount', 0.5), ('acceptedItemCount', 1),
                                 ('insertedItemCount', 1)]:
                changed = copy.deepcopy(report)
                bad = next(row for row in changed['scans'] if row['providerKey'] == provider)
                bad['observability'][field] = value
                assert not accepted(candidate, changed), (provider, field, value)
            for field in ('fetched', 'inserted', 'projected', 'skippedDuplicates'):
                changed = copy.deepcopy(report)
                next(row for row in changed['scans'] if row['providerKey'] == provider)[field] = 1
                assert not accepted(candidate, changed), (provider, field)
            for count in (0, -1, 0.5, 80):
                changed = copy.deepcopy(report)
                changed['targetWindow']['providerCounts'][provider] = count
                assert not accepted(candidate, changed), (provider, count)
            changed = copy.deepcopy(report)
            changed['qualityGates']['partialProviderCoverageIsExplicit'] = False
            assert not accepted(candidate, changed), provider
            assert failed['observability']['slo']['evaluatedItemCount'] == 79
        # Multiple explicitly classified provider outages cannot make an
        # unrelated healthy scan unavailable. Unknown infrastructure outcomes
        # retain the older, narrower closure policy.
        for failure_count in (3, 4, 5):
            report = fixture(PROVIDERS[0])
            template = report['scans'][0]['observability']
            for row in report['scans'][1:failure_count]:
                row.update(status='failed', acquisitionMode='live_collection', fetched=0,
                           inserted=0, projected=0, skippedDuplicates=0,
                           observability=copy.deepcopy(template))
                report['targetWindow']['providerCounts'][row['providerKey']] = 79
            assert not accepted(original, report), failure_count
            assert accepted(candidate, report), failure_count
            report['scans'][failure_count-1]['observability']['failureKind'] = 'unknown'
            report['scans'][failure_count-1]['observability']['coverageState'] = 'partial'
            assert not accepted(candidate, report), ('unknown', failure_count)
        # Exhaust every non-empty set of affected providers, including a
        # healthy source before and after a failed one in acquisition order.
        # These are artifact lifecycle decisions, not process isolation proof.
        for size in range(1, len(PROVIDERS) + 1):
            for affected in combinations(PROVIDERS, size):
                for kind in ('unavailable', 'rate_limited', 'auth_failed', 'invalid_query'):
                    value = fixture(affected[0])
                    prototype = next(row for row in value['scans'] if row['providerKey'] == affected[0])
                    for row in value['scans']:
                        provider = row['providerKey']
                        if provider not in affected:
                            continue
                        row.update(copy.deepcopy(prototype))
                        row['providerKey'] = provider
                        row['observability']['failureKind'] = kind
                        if kind != 'rate_limited':
                            row['observability']['coverageState'] = 'partial'
                            row['observability']['rateLimitEventCount'] = 0
                        value['targetWindow']['providerCounts'][provider] = 79
                    assert accepted(candidate, value), (affected, kind)
                    if size >= 3:
                        uncertain = copy.deepcopy(value)
                        failed = next(row for row in uncertain['scans']
                                      if row['providerKey'] == affected[-1])
                        failed['observability']['failureKind'] = 'unknown'
                        failed['observability']['coverageState'] = 'partial'
                        assert not accepted(candidate, uncertain), (affected, 'unknown')
        skipped = fixture('x-twitter')
        next(row for row in skipped['scans'] if row['providerKey'] == 'x-twitter')['status'] = 'skipped'
        assert not accepted(candidate, skipped), 'skipped source remains outside this candidate'
        subprocess.run(['patch', '--reverse', '--batch', '--fuzz=0', '-p1', '-i', str(PATCH)],
                       cwd=root, check=True, stdout=subprocess.DEVNULL)
        assert digest(candidate) == BEFORE
        for relative, (_, before, _) in DEPENDENCIES.items():
            assert digest(root / relative) == before
        print('PATCH_AND_DEGRADED_PROVIDER_REGRESSION_PASSED')


if __name__ == '__main__':
    main()
