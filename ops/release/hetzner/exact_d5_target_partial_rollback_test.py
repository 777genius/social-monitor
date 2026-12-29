"""Partial API replacement through the real journal engine; all host/DB facts are synthetic."""
import copy
import unittest
from unittest.mock import patch

import cohort_controller_test as cohort_fixture
from cohort_controller_test import KEY, IMAGE, OLD_IMAGE, SHA
from contract import Denied, atomic, read_json
import exact_d5_target_policy as policy
import exact_d5_target_publications as publications
from exact_d5_target_publications_test import census


class PartialApiRollbackTests(unittest.TestCase):
    def setUp(self):
        self.fixture = cohort_fixture.EngineTests()
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        self.original_api = copy.deepcopy(self.fixture.runtime.values['api'])
        self.path = self.fixture.engine.path('transactions', KEY)

    def interrupted(self, missing=False):
        f = self.fixture
        f.engine.activate(KEY)
        f.drained()
        if missing:
            def removed(*args):
                self.assertEqual(args[-1], 'api')
                del f.runtime.values['api']
                raise RuntimeError('after-remove')
            with patch.object(f.engine.host, 'up', side_effect=removed), self.assertRaises(RuntimeError):
                f.engine.activate(KEY)
        else:
            f.runtime.fail_service, f.runtime.fail_when = 'api', 'created'
            with self.assertRaises(RuntimeError):
                f.engine.activate(KEY)
            # Complete the existing fixture's synthetic never-started Docker state.
            f.runtime.values['api']['State'].update(Pid=0, Restarting=False)
        previous = read_json(self.path)
        self.assertEqual(previous['direction'], 'activate')
        self.assertIn('api', previous['up_intents'])
        binding = {k: f.admission[k] for k in policy.TARGET_BINDING}
        for name, value in (('TARGET', SHA), ('TARGET_BINDING', binding), ('OLD_IMAGE', OLD_IMAGE)):
            handle = patch.object(policy, name, value)
            handle.start()
            self.addCleanup(handle.stop)
        return previous

    def fresh(self):
        f = self.fixture
        engine = f.fresh()
        up = engine.host.up
        def recreate(images, sources, path, fingerprint, service):
            # LiveHost.up mutates a DTO; a real Compose create also works after removal.
            if service == 'api' and service not in f.runtime.values:
                f.runtime.values[service] = copy.deepcopy(self.original_api)
            return up(images, sources, path, fingerprint, service)
        engine.host.up = recreate
        return engine

    def restored(self, previous, mode):
        before = list(self.fixture.runtime.effects)
        with patch.object(publications, 'empty', return_value=census()) as observe:
            receipt = self.fresh().rollback(KEY)
            effects = list(self.fixture.runtime.effects)
            self.assertEqual(self.fresh().rollback(KEY), receipt)
        self.assertEqual(receipt['outcome'], 'rolled-back')
        self.assertEqual(self.fixture.runtime.values['api']['Image'], OLD_IMAGE)
        self.assertEqual(self.fixture.runtime.effects, effects)
        self.assertNotIn('start-api', effects[len(before):])
        self.assertTrue(any(call.kwargs.get('stopped_api') is True for call in observe.call_args_list))
        tx = read_json(self.path)
        self.assertEqual(tx['forward_api'], {'origin_id': previous['origin_ids']['api'],
            'intent_ns': previous['up_intents']['api'], 'created_id': previous.get('created_ids', {}).get('api')})
        self.assertEqual(tx['publication_fence']['mode'], mode)

    def test_removed_api_restores_old_image_and_replays_without_target_start(self):
        self.restored(self.interrupted(missing=True), 'missing-api')

    def test_never_started_api_restores_old_image_and_replays_without_target_start(self):
        self.restored(self.interrupted(), 'never-started-api')

    def test_missing_api_without_forward_intent_is_not_certified(self):
        self.interrupted(missing=True)
        previous = read_json(self.path)
        previous['up_intents'].pop('api')
        atomic(self.path, previous)
        before = list(self.fixture.runtime.effects)
        with patch.object(publications, 'empty', return_value=census()), self.assertRaises(Denied):
            self.fresh().rollback(KEY)
        self.assertEqual(self.fixture.runtime.effects, before)

    def test_foreign_original_or_recorded_created_identity_is_not_certified(self):
        previous = self.interrupted()
        before = list(self.fixture.runtime.effects)
        for field in ('origin_ids', 'created_ids'):
            changed = copy.deepcopy(previous)
            changed.setdefault(field, {})['api'] = 'e' * 64
            atomic(self.path, changed)
            with self.subTest(field=field), patch.object(publications, 'empty', return_value=census()), \
                    self.assertRaises(Denied):
                self.fresh().rollback(KEY)
            self.assertEqual(self.fixture.runtime.effects, before)

    def test_never_started_requires_exact_zero_process_state(self):
        previous = self.interrupted()
        value = self.fixture.runtime.values['api']
        original = copy.deepcopy(value)
        before = list(self.fixture.runtime.effects)
        for field, wrong in (('Pid', 7), ('Pid', False), ('StartedAt', '2026-12-04T18:00:00Z'),
                             ('Restarting', True), ('RestartCount', 1)):
            value.clear()
            value.update(copy.deepcopy(original))
            if field == 'RestartCount':
                value[field] = wrong
            else:
                value['State'][field] = wrong
            atomic(self.path, previous)
            with self.subTest(field=field), patch.object(publications, 'empty', return_value=census()), \
                    self.assertRaises(Denied):
                self.fresh().rollback(KEY)
            self.assertEqual(self.fixture.runtime.effects, before)

    def test_recorded_created_id_still_requires_creation_after_forward_intent(self):
        previous = self.interrupted()
        value = self.fixture.runtime.values['api']
        previous.setdefault('created_ids', {})['api'] = value['Id']
        atomic(self.path, previous)
        value['Created'] = '1970-01-01T00:00:00Z'
        before = list(self.fixture.runtime.effects)
        with patch.object(publications, 'empty', return_value=census()), self.assertRaises(Denied):
            self.fresh().rollback(KEY)
        self.assertEqual(self.fixture.runtime.effects, before)

    def test_durable_fence_replay_reobserves_without_starting_target(self):
        previous = self.interrupted()
        before = list(self.fixture.runtime.effects)
        def lost_observation(core, **options):
            if options.get('stopped_api'):
                raise RuntimeError('observer-unavailable')
            return census()
        with patch.object(publications, 'empty', side_effect=lost_observation), \
                self.assertRaisesRegex(RuntimeError, 'observer-unavailable'):
            self.fresh().rollback(KEY)
        self.assertEqual(read_json(self.path)['publication_fence']['mode'], 'never-started-api')
        self.assertEqual(self.fixture.runtime.effects, before)
        self.restored(previous, 'never-started-api')

    def test_late_api_start_or_payloads_prevent_recovery_effects(self):
        self.interrupted()
        def lost_observation(core, **options):
            if options.get('stopped_api'):
                raise RuntimeError('observer-unavailable')
            return census()
        with patch.object(publications, 'empty', side_effect=lost_observation), self.assertRaises(RuntimeError):
            self.fresh().rollback(KEY)
        value = self.fixture.runtime.values['api']
        before = list(self.fixture.runtime.effects)
        value['State']['Running'] = True
        with patch.object(publications, 'empty', return_value=census()), self.assertRaises(Denied):
            self.fresh().rollback(KEY)
        value['State']['Running'] = False
        for field in ('active', 'api_sessions', 'prepared_transactions'):
            with self.subTest(field=field), patch.object(publications, 'observe', return_value={**census(), field: 1}), \
                    self.assertRaises(Denied):
                self.fresh().rollback(KEY)
        self.assertEqual(self.fixture.runtime.effects, before)
        self.assertEqual(value['Image'], IMAGE)


if __name__ == '__main__':
    unittest.main()
