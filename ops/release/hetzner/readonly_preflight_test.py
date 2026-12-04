"""Existing read-only verbs must not initialize state, admit, signal or recover."""
import copy
from pathlib import Path
import stat
import tempfile
import unittest
from unittest.mock import Mock, patch

from backend_controller import BackendRelease
from backend_controller_test import Cohort, Docker, OLD_IMAGE, SERVICE
from cohort_controller import CohortRelease
from contract import Denied, MACHINE, atomic
from controller import Controller

SHA, RUN = 'a' * 40, '123'
KEY = SHA + '-' + RUN


def inventory(root):
    return {str(path.relative_to(root)): (stat.S_IMODE(path.stat().st_mode),
            path.read_bytes() if path.is_file() else None) for path in root.rglob('*')}


class ReadonlyPreflightTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        (self.root / 'controller.lock').touch(mode=0o600)
        self.docker = Docker()
        self.core = Controller({'state': str(self.root), 'inbox': str(self.root / 'inbox')}, self.docker)
        self.core.identity = lambda: MACHINE
        original = self.docker.evidence

        def evidence(verb, binding):
            if verb == 'preflight':
                self.docker.evidence_calls.append(verb)
                self.assertEqual(binding, {})
                return {'configured': True, 'legacy_workflow': 'disabled_manually'}
            return original(verb, binding)

        self.docker.evidence = evidence

    def tearDown(self):
        self.temporary.cleanup()

    def test_backend_preflight_uses_existing_lock_and_never_initializes_or_mutates(self):
        before, containers = inventory(self.root), copy.deepcopy(self.docker.values)
        with patch('backend_controller.BackendHost', side_effect=lambda host, root: Cohort(host)), \
             patch.object(BackendRelease, 'initialize', side_effect=AssertionError('state write')), \
             patch.object(BackendRelease, 'activate', side_effect=AssertionError('activation')):
            result = self.core.dispatch('backend-preflight')
        self.assertEqual(result['active_image_ids'], {'api': OLD_IMAGE, SERVICE: OLD_IMAGE})
        self.assertEqual(self.docker.evidence_calls, ['worker-capability', 'preflight'])
        self.assertEqual(self.docker.effects, [])
        self.assertEqual(self.docker.values, containers)
        self.assertEqual(inventory(self.root), before)
        self.assertFalse((self.root / 'backend').exists())

    def test_backend_capability_denial_has_no_repair_or_state_effects(self):
        self.docker.marker = False
        before = inventory(self.root)
        with patch('backend_controller.BackendHost', side_effect=lambda host, root: Cohort(host)), \
             patch.object(BackendRelease, 'initialize', side_effect=AssertionError('state write')):
            with self.assertRaisesRegex(Denied, 'worker-drain-capability-missing'):
                self.core.dispatch('backend-preflight')
        self.assertEqual(self.docker.effects, [])
        self.assertEqual(inventory(self.root), before)

    def test_exact_cohort_receipt_reads_do_not_run_probe_or_create_missing_state(self):
        directory = self.root / 'cohort' / 'receipts'
        directory.mkdir(parents=True)
        for suffix, outcome in (('', 'activated'), ('-rollback', 'rolled-back')):
            atomic(directory / (KEY + suffix + '.json'), {'recorded': outcome})
        before = inventory(self.root)
        probe = Mock(side_effect=AssertionError('live frontend probe'))
        with patch('cohort_wire.make_runtime_frontend_probe', return_value=probe), \
             patch.object(CohortRelease, 'initialize', side_effect=AssertionError('state write')), \
             patch.object(CohortRelease, 'activate', side_effect=AssertionError('activation')):
            self.assertEqual(self.core.dispatch('cohort-receipt ' + KEY), {'recorded': 'activated'})
            self.assertEqual(self.core.dispatch('cohort-receipt ' + KEY + '-rollback'), {'recorded': 'rolled-back'})
            with self.assertRaises(FileNotFoundError):
                self.core.dispatch('cohort-receipt ' + SHA + '-124')
        probe.assert_not_called()
        self.assertEqual(self.docker.effects, [])
        self.assertEqual(self.docker.evidence_calls, [])
        self.assertEqual(inventory(self.root), before)


if __name__ == '__main__':
    unittest.main()
