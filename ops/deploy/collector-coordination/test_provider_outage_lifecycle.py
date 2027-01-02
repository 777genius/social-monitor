"""Cross-boundary regression against the patched native outage policy.

This uses synthetic artifacts and native closure callbacks; it is not a live
provider, PostgreSQL, watchdog, or production end-to-end test.
"""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import unittest

import ledger_test_support as support
from terminal_evidence import digest, main_proof

ROOT = Path(__file__).resolve().parents[3]
PATCH = ROOT / 'docs/operations/collection-20261218/provider-degraded-coverage.patch'
FIXTURE = Path(__file__).parent / 'test-fixtures/provider-outage-preimage.sh'
BEFORE = '1d86ed8fbe0e296fdc5fd5c3cf00df57c2864ffd845c6df0695424baf1340359'
AFTER = '0bdcf96acec5c7b3e4eb13cdcc16114e983a8abb03f1897b86fb649a4f24bf43'
FIXTURE_BEFORE = 'f3b96fdae12c4d904c7638e610f898b7d3a1704c5ea18b5e3572e529f82fccc1'
FIXTURE_AFTER = '5ac549e241bac80a799afeb603f3b12abd1db8dccd4d25d1cdb670e583e8c0f1'
PROVIDERS = ('github-trending-page', 'hacker-news', 'rss', 'reddit', 'x-twitter')


class ProviderOutageLifecycleTest(support.LedgerFixture, unittest.TestCase):
    def setUp(self):
        super().setUp()
        capture = os.environ.get('COLLECTION_POLICY_PREIMAGE')
        original = Path(capture) if capture else FIXTURE
        self.assertFalse(original.is_symlink())
        raw = original.read_bytes()
        self.assertEqual(hashlib.sha256(raw).hexdigest(), BEFORE if capture else FIXTURE_BEFORE)
        if capture:
            fragment = FIXTURE.read_text().split('  [[ $mode == current-slot ]] || return 1\n', 1)[1]
            fragment = fragment.rsplit('  return 1\n}\n', 1)[0]
            self.assertIn(fragment.encode(), raw)
        self.policy = self.root / 'usr/local/sbin/social-monitor-posts-provider-policy.sh'
        self.policy.parent.mkdir(parents=True)
        self.policy.write_bytes(raw)
        self.artifact = self.root / 'synthetic.json'
        self.artifact.write_text(json.dumps(self.report('x-twitter')))
        self.assertFalse(self.classify(), 'the preimage must reproduce the observed rejection')
        policy_patch = PATCH.read_text().split('--- a/usr/local/sbin/social-monitor-posts-once\n', 1)[0]
        subprocess.run(['patch', '--batch', '--fuzz=0', '-p1'], input=policy_patch,
                       text=True, cwd=self.root, check=True, stdout=subprocess.DEVNULL)
        self.assertEqual(hashlib.sha256(self.policy.read_bytes()).hexdigest(), AFTER if capture else FIXTURE_AFTER)

    def report(self, failed_provider):
        scans = [{'providerKey': provider, 'status': 'succeeded'} for provider in PROVIDERS]
        failed = next(row for row in scans if row['providerKey'] == failed_provider)
        failed.update(status='failed', acquisitionMode='live_collection', fetched=0,
                      inserted=0, projected=0, skippedDuplicates=0,
                      observability={'failureKind': 'rate_limited', 'coverageState': 'degraded',
                                     'rateLimitEventCount': 1, 'acceptedItemCount': 0,
                                     'insertedItemCount': 0, 'slo': {'evaluatedItemCount': 79}})
        return {'schemaVersion': 1, 'artifactFormat': 'reader-summary-clean-real-day-collection-v1',
                'generatedBy': 'npm run run:reader-summary-clean-real-day-collection',
                'run': {'collectionDate': '2026-12-05'}, 'blockingPassed': False,
                'model': {'liveNetwork': True}, 'inputs': {'providerKeys': list(PROVIDERS)},
                'qualityGates': {'everyRequestedProviderSucceeded': False,
                                 'partialProviderCoverageIsExplicit': True},
                'targetWindow': {'providerCounts': {failed_provider: 79}}, 'scans': scans}

    def classify(self):
        result = subprocess.run(['bash', '-c',
            'source "$1"; partial_artifact "$2" 2026-12-05 current-slot',
            '_', str(self.policy), str(self.artifact)], stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL, check=False)
        return result.returncode == 0

    def test_rate_limited_provider_closes_partial_and_next_source_can_claim(self):
        # Each case exercises the same real policy, native proof binding and
        # durable scheduler transition. Native closure observations are fakes.
        for index, provider in enumerate(PROVIDERS):
            with self.subTest(provider=provider):
                if index:
                    self.tearDown()
                    self.setUp()
                self.artifact.write_text(json.dumps(self.report(provider)))
                self.assertTrue(self.classify())
                artifact_sha = digest(self.artifact.read_bytes())
                tick, claim = self.claimed()
                self.queue.launch_intent(tick.identity, claim['claim'], support.OWNER,
                                         support.NOW+2, support.NATIVE)
                artifact = 'collection-20261205-04-' + support.ATTEMPT.split('-', 1)[1]
                started = (f'STARTED mode=current-slot date=2026-12-05 artifact={artifact} '
                           'slot=04\n').encode()
                binding = self.queue.bind_attempt(tick.identity, claim['claim'], support.OWNER,
                    support.ATTEMPT, digest(started), artifact, support.NOW+3, support.NATIVE)
                state = (f'COMPLETED_PARTIAL mode=current-slot date=2026-12-05 artifact={artifact} '
                         'slot=04 exit=0\n').encode()
                proof = f'sha256={digest(state)} artifact_sha256={artifact_sha}\n'.encode()
                seal = f'state_sha256={digest(state)} proof_sha256={digest(proof)}\n'.encode()
                receipt = main_proof(binding, started, state, proof, seal, artifact_sha, support.NOW+4)
                def synthetic_native_closure(bound, retained):
                    return (bound == binding and retained == receipt and self.classify()
                            and digest(self.artifact.read_bytes()) == artifact_sha)
                self.assertEqual(self.queue.finish(tick.identity, claim['claim'], receipt,
                                 support.NOW+5, synthetic_native_closure), 'PARTIAL')
                telegram = self.tick('hiaimediaen', invocation='3'*32, deadline=support.NOW+3600)
                owner = dict(support.OWNER, unit='social-monitor-telegram-channel.service')
                next_claim = self.queue.claim(owner, 'hiaimediaen', support.NOW+6,
                                              support.NATIVE, 1, 'b'*64)
                self.assertEqual(next_claim['id'], telegram.identity)

    def test_changed_artifact_does_not_authorize_a_partial_terminal(self):
        self.artifact.write_text(json.dumps(self.report('x-twitter')))
        self.assertTrue(self.classify())
        original = digest(self.artifact.read_bytes())
        tick, claim, binding = self.running()
        receipt = self.receipt(binding, 'PARTIAL')
        self.artifact.write_text('{}')
        result = self.queue.finish(tick.identity, claim['claim'], receipt, support.NOW+5,
            lambda *_: self.classify() and digest(self.artifact.read_bytes()) == original)
        self.assertEqual(result, 'UNKNOWN')
        telegram = self.tick('hiaimediaen', invocation='3'*32, deadline=support.NOW+3600)
        owner = dict(support.OWNER, unit='social-monitor-telegram-channel.service')
        self.assertIsNone(self.queue.claim(owner, telegram.source, support.NOW+6,
                                           support.NATIVE, 1, 'b'*64))
