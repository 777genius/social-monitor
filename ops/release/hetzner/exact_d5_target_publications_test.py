"""Read-only observer contract: RLS-hidden counts and outstanding writes deny."""
from datetime import datetime, timezone
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from contract import Denied
from cohort_controller import CohortRelease
from frontend_host import MOUNTS
import exact_d5_target_policy as policy
import exact_d5_target_publications as publications
import exact_d5_target_rollback as rollback


def census():
    return {'version': 1, 'system_identifier': '1111111111111111111', 'database': 'social_monitor',
        'port': '5432', 'observer_role': 'postgres', 'complete_visibility': True, 'read_only': True,
        'snapshot': '1:2:', 'observed_at': '2026-12-04T19:00:00Z', 'tables': 2,
        'active': 0, 'payloads': 0, 'source_references': 0, 'api_sessions': 0, 'prepared_transactions': 0}


class CensusTests(unittest.TestCase):
    def setUp(self):
        self.core = SimpleNamespace(c={'backup_identity': {'system_identifier': '1111111111111111111'}})

    def observe(self, value, **kw):
        with patch.object(publications.IdentityLease, 'command', return_value=json.dumps(value)) as command:
            result = publications.empty(self.core, **kw)
        self.assertIn('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY', command.call_args.kwargs['data'])
        self.assertIn('ROLLBACK;', command.call_args.kwargs['data'])
        self.assertIs(command.call_args.kwargs['read_only'], True)
        return result

    def test_complete_global_zero_and_pre_schema_absence(self):
        self.assertEqual(self.observe(census(), stopped_api=True)['tables'], 2)
        absent = census(); absent['tables'] = 0
        for key in ('active', 'payloads', 'source_references', 'api_sessions', 'prepared_transactions'): absent[key] = None
        self.assertEqual(self.observe(absent, absent=True)['tables'], 0)
        with self.assertRaises(Denied): self.observe(absent)

    def test_hidden_positive_partial_foreign_or_writable_observations_deny(self):
        changes = [('complete_visibility', False), ('read_only', False), ('observer_role', 'runtime'),
            ('system_identifier', '2222222222222222222'), ('tables', 1), ('active', 1), ('payloads', 1),
            ('source_references', 1), ('api_sessions', 1), ('prepared_transactions', 1), ('active', True)]
        for key, value in changes:
            with self.subTest(key=key), self.assertRaises(Denied):
                self.observe({**census(), key: value}, stopped_api=True)

    def test_payload_snapshot_is_fresh_after_proven_api_quiescence(self):
        # Simulate a commit after the first payload snapshot but before its
        # dynamic activity view reports zero. The second snapshot must see it.
        with patch.object(publications, 'observe', side_effect=[census(), {**census(), 'active': 1, 'payloads': 1}]) as read, \
             self.assertRaisesRegex(Denied, 'exact-transition-evidence-changed'):
            publications.empty(self.core, stopped_api=True)
        self.assertEqual(read.call_count, 2)


class RollbackFenceTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / 'transaction.json'
        self.cohort = Mock()
        self.cohort.path.return_value = self.path
        self.admission = {**policy.TARGET_BINDING, 'previous_container_ids': {'api': 'a' * 64}}
        self.targets = {'api': {'id': 'b' * 64, 'image': policy.TARGET_BINDING['image_id'], 'running': True}}
        self.value = {'Id': 'b' * 64, 'Image': policy.TARGET_BINDING['image_id'], 'RestartCount': 0,
            'State': {'StartedAt': '2026-12-04T18:00:00Z', 'Running': True, 'Restarting': False,
                      'OOMKilled': False, 'Status': 'running', 'ExitCode': 0, 'FinishedAt': '0001-01-01T00:00:00Z'}}
        self.values = {'api': self.value}
        self.cohort.observe.side_effect = lambda *a, **kw: ({}, self.targets, self.values)
        self.tx = {'direction': 'rollback'}

    def stop(self, *args):
        saved = json.loads(self.path.read_text())
        self.assertEqual(saved['publication_fence']['mode'], 'stop-intent')
        self.assertEqual(args, ('stop', '--time', '60', 'b' * 64))
        finished = datetime.fromtimestamp(saved['publication_fence']['intent_ns'] / 1e9 + 1, timezone.utc).isoformat()
        self.value['State'].update(Running=False, Status='exited', ExitCode=143, FinishedAt=finished)
        self.targets['api']['running'] = False

    def prepare(self):
        return rollback.prepare(self.cohort, 'fixed-key', self.tx, self.admission, self.targets, self.values)

    def test_intent_precedes_stop_and_retries_only_reobserve(self):
        self.cohort.core.host.docker.side_effect = self.stop
        with patch.object(publications, 'empty', return_value=census()) as observed:
            self.prepare(); self.prepare()
            self.assertGreaterEqual(observed.call_count, 4)
        self.cohort.core.host.docker.assert_called_once()
        self.assertEqual(self.tx['publication_fence']['mode'], 'stopped')

    def test_nonempty_census_denies_before_stop(self):
        with patch.object(publications, 'empty', side_effect=Denied('exact-transition-evidence-changed')), \
             self.assertRaises(Denied): self.prepare()
        self.cohort.core.host.docker.assert_not_called()
        self.assertFalse(self.path.exists())

    def test_uncertain_signal_is_not_replayed_and_force_kill_is_not_accepted(self):
        with patch.object(publications, 'empty', return_value=census()), self.assertRaises(Denied): self.prepare()
        self.cohort.core.host.docker.assert_called_once()
        self.cohort.core.host.docker.reset_mock()
        with patch.object(publications, 'empty', return_value=census()), self.assertRaises(Denied): self.prepare()
        self.cohort.core.host.docker.assert_not_called()
        self.stop('stop', '--time', '60', 'b' * 64)
        self.value['State']['ExitCode'] = 137
        with patch.object(publications, 'empty', return_value=census()), self.assertRaises(Denied): self.prepare()

    def test_restart_and_new_payload_after_fence_fail_closed(self):
        self.cohort.core.host.docker.side_effect = self.stop
        with patch.object(publications, 'empty', return_value=census()): self.prepare()
        self.value['RestartCount'] = 1
        with patch.object(publications, 'empty', return_value=census()), self.assertRaises(Denied):
            rollback.verify(self.cohort, self.tx, self.admission, self.targets, self.values)
        self.value['RestartCount'] = 0
        with patch.object(publications, 'empty', side_effect=Denied('exact-transition-evidence-changed')), \
             self.assertRaises(Denied):
            rollback.verify(self.cohort, self.tx, self.admission, self.targets, self.values)

    def test_unmodified_old_api_needs_no_stop_but_still_requires_empty_publications(self):
        self.targets['api'].update(id='a' * 64, image=policy.OLD_IMAGE)
        self.value.update(Id='a' * 64, Image=policy.OLD_IMAGE)
        with patch.object(publications, 'empty', return_value=census()): self.prepare()
        self.cohort.core.host.docker.assert_not_called()
        self.assertEqual(self.tx['publication_fence']['mode'], 'old-api')

    def test_already_terminal_api_uses_typed_recovery_without_any_signal(self):
        self.value['State'].update(Running=False, Status='exited', ExitCode=1,
                                   FinishedAt='2026-12-04T18:30:00Z')
        self.targets['api']['running'] = False
        self.value['HostConfig'] = {'RestartPolicy': {'Name': 'unless-stopped', 'MaximumRetryCount': 0}}
        def disable_restart(*args):
            self.assertEqual(args, ('update', '--restart=no', 'b' * 64))
            self.assertEqual(json.loads(self.path.read_text())['publication_fence']['mode'], 'terminal-intent')
            self.value['HostConfig']['RestartPolicy'] = {'Name': 'no', 'MaximumRetryCount': 0}
        self.cohort.core.host.docker.side_effect = disable_restart
        with patch.object(publications, 'empty', return_value=census()):
            self.prepare(); self.prepare()
        self.cohort.core.host.docker.assert_called_once()
        self.assertEqual(self.tx['publication_fence']['mode'], 'terminal-recovery')
        self.assertEqual(self.tx['publication_fence']['exit_code'], 1)


class CohortIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)

    def fixture(self):
        core = Mock(); core.state = Path(self.tmp.name)
        cohort = CohortRelease(core, Mock())
        (cohort.root / 'transactions').mkdir(parents=True)
        cohort.host = Mock(); cohort.front_ref = Mock(); cohort.restore_worker_policy = Mock(return_value={})
        cohort.desired_frontend = Mock(return_value=True)
        sources = {name: '/synthetic/source/' + str(index) for index, name in enumerate(MOUNTS)}
        images = {s: policy.OLD_IMAGE for s in ('api', 'jev-intelligence-worker', 'frontend')}
        cohort.desired = Mock(return_value=(images, {}, sources, {}, 'sha256:' + 'f' * 64))
        targets = {s: {'id': str(index) * 64, 'image': images[s], 'running': True}
                   for index, s in enumerate(images, 1)}
        values = {s: {} for s in images}
        tx = {'direction': 'rollback', 'origin_ids': {s: v['id'] for s, v in targets.items()},
              'publication_fence': {'mode': 'old-api'}}
        admission = {**policy.TARGET_BINDING, 'previous_container_ids': {'api': targets['api']['id']}}
        return cohort, tx, admission, targets, values

    def test_nonempty_publications_block_real_cohort_convergence_before_effects(self):
        cohort, tx, admission, targets, values = self.fixture()
        with patch('cohort_controller.trusted'), patch('cohort_controller.private_file_digest', return_value='sha256:'+'f'*64), \
             patch.object(publications, 'empty', side_effect=Denied('exact-transition-evidence-changed')), \
             self.assertRaisesRegex(Denied, 'exact-transition-evidence-changed'):
            cohort.converge('fixed-key', tx, admission, targets, values)
        cohort.host.up.assert_not_called(); cohort.core.host.docker.assert_not_called()
        cohort.restore_worker_policy.assert_not_called()
        self.assertEqual(tx['publication_fence_denials'][0]['diagnostic']['host_code'],
                         'exact-transition-evidence-changed')

    def test_already_restored_cohort_can_converge_with_empty_retained_schema(self):
        cohort, tx, admission, targets, values = self.fixture()
        with patch('cohort_controller.trusted'), patch('cohort_controller.private_file_digest', return_value='sha256:'+'f'*64), \
             patch.object(publications, 'empty', return_value=census()) as observe:
            result = cohort.converge('fixed-key', tx, admission, targets, values)
        self.assertEqual(result[0], targets)
        self.assertEqual(observe.call_count, 3)
        cohort.host.up.assert_not_called(); cohort.core.host.docker.assert_not_called()


if __name__ == '__main__':
    unittest.main()
