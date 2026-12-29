#!/usr/bin/env python3
"""Test the exact captured host policy against synthetic collection reports.

This never connects to production and never installs the resulting policy.
"""
import copy
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

BEFORE = '0bdcf96acec5c7b3e4eb13cdcc16114e983a8abb03f1897b86fb649a4f24bf43'
AFTER = '46ae23cec7fc2654601ea701cd6a828dbe61cf0a8aa0d05d90746f2d9487e8ab'
PATCH = Path(__file__).with_name('reject-unknown-execution.patch').resolve()
PROVIDERS = ('github-trending-page', 'hacker-news', 'rss', 'reddit', 'x-twitter')


def fixture(provider):
    scans = [{'providerKey': name, 'status': 'succeeded'} for name in PROVIDERS]
    failed = next(scan for scan in scans if scan['providerKey'] == provider)
    failed.update(status='failed', acquisitionMode='live_collection', fetched=0,
                  inserted=0, projected=0, skippedDuplicates=0,
                  observability={'failureKind': 'unknown', 'coverageState': 'unavailable',
                                 'rateLimitEventCount': 0, 'acceptedItemCount': 0,
                                 'insertedItemCount': 0, 'slo': {'evaluatedItemCount': 0}})
    return {'schemaVersion': 1, 'artifactFormat': 'reader-summary-clean-real-day-collection-v1',
            'generatedBy': 'npm run run:reader-summary-clean-real-day-collection',
            'run': {'collectionDate': '2026-12-18'}, 'blockingPassed': False,
            'model': {'liveNetwork': True}, 'inputs': {'providerKeys': list(PROVIDERS)},
            'qualityGates': {'everyRequestedProviderSucceeded': False,
                             'partialProviderCoverageIsExplicit': True},
            'targetWindow': {'providerCounts': {provider: 0}}, 'scans': scans}


def accepts(policy, artifact):
    return subprocess.run(['bash', '-c', 'source "$1"; partial_artifact "$2" 2026-12-18 current-slot',
                           '_', str(policy), str(artifact)], capture_output=True).returncode == 0


def check_all_entrypoints(root, policy):
    # A sentinel replaces the downstream validator to prove each route invokes
    # the new gate before accepting an otherwise successful validation.
    prefix = '/srv/platform/projects/social-monitor/volumes/collection-artifacts/'
    local_prefix = str(root / 'artifacts') + '/'
    text = policy.read_text().replace(prefix, local_prefix)
    artifact = root / 'artifacts/collection-test/reader-summary-clean-real-day-collection.2026-12-18.v1.json'
    artifact.parent.mkdir(parents=True)
    artifact.write_text('{}')
    gate = '''  if [[ $artifact_mode == current-slot ]]; then
    [[ $artifact_name =~ ^[a-z0-9-]+$ ]] || return 1
    artifact_path="''' + local_prefix + '''$artifact_name/reader-summary-clean-real-day-collection.$artifact_day.v1.json"
    known_execution_states "$artifact_path" || return 1
  fi
'''
    partial_gate = '  if [[ $mode == current-slot ]]; then known_execution_states "$path" || return 1; fi\n'
    if text.count(gate) != 2 or text.count(partial_gate) != 1:
        raise AssertionError('unexpected entrypoint gate inventory')
    commands = {
        'valid_artifact': 'valid_artifact current-slot 2026-12-18 collection-test partial',
        'partial_artifact': 'partial_artifact "$2" 2026-12-18 current-slot',
        'valid_hn_rss_recovery': 'valid_hn_rss_recovery current-slot 2026-12-18 collection-test partial',
    }

    def accepted(candidate, command):
        script = root / 'entrypoint-policy.sh'
        script.write_text(candidate)
        shell = ('source "$1"; jq() { return 0; }; known_execution_states() { return 1; }; ' + command)
        return subprocess.run(['bash', '-c', shell, '_', str(script), str(artifact)],
                              capture_output=True).returncode == 0

    for name, command in commands.items():
        if accepted(text, command):
            raise AssertionError(f'entrypoint did not enforce execution gate: {name}')
        if name == 'partial_artifact':
            mutated = text.replace(partial_gate, '', 1)
        else:
            start = text.index(name + '() {')
            at = text.index(gate, start)
            mutated = text[:at] + text[at:].replace(gate, '', 1)
        if not accepted(mutated, command):
            raise AssertionError(f'entrypoint regression did not detect removed gate: {name}')


def main():
    if not __debug__ or len(sys.argv) != 2:
        raise SystemExit('usage: python3 test-unknown-execution-policy.py EXACT_POLICY_PREIMAGE')
    source = Path(sys.argv[1])
    if source.is_symlink() or not source.is_file() or hashlib.sha256(source.read_bytes()).hexdigest() != BEFORE:
        raise SystemExit('policy preimage mismatch')
    with tempfile.TemporaryDirectory(prefix='TEST-unknown-execution-policy-') as directory:
        root = Path(directory)
        policy = root / 'usr/local/sbin/social-monitor-posts-provider-policy.sh'
        policy.parent.mkdir(parents=True)
        shutil.copyfile(source, policy)
        subprocess.run(['patch', '--batch', '--fuzz=0', '-p1', '-i', str(PATCH)],
                       cwd=root, check=True, stdout=subprocess.DEVNULL)
        if hashlib.sha256(policy.read_bytes()).hexdigest() != AFTER:
            raise SystemExit('policy postimage mismatch')
        subprocess.run(['bash', '-n', str(policy)], check=True)
        artifact = root / 'synthetic.json'
        for provider in PROVIDERS:
            recorded = fixture(provider)
            artifact.write_text(json.dumps(recorded))
            if not accepts(source, artifact) or not accepts(policy, artifact):
                raise AssertionError(f'recorded outage behavior changed: {provider}')
            for state in ('unknown', 'completed', None, 4):
                changed = copy.deepcopy(recorded)
                next(row for row in changed['scans'] if row['providerKey'] == provider)['executionState'] = state
                artifact.write_text(json.dumps(changed))
                if not accepts(source, artifact) or accepts(policy, artifact):
                    raise AssertionError(f'unknown execution guard failed: {provider}')
        check_all_entrypoints(root, policy)
        print('UNKNOWN_EXECUTION_POLICY_REGRESSION_PASSED')


if __name__ == '__main__':
    main()
