"""Contract fixtures do not substitute for the real native receipt and pin."""
import copy
import json
import unittest
from unittest.mock import Mock, patch
from contract import Denied
from operator_config import sha_bytes
import exact_d5_target_runtime as runtime
from exact_d5_target_test_support import native, TEST_SHA, DAEMON


class NativeReceiptTests(unittest.TestCase):
    def setUp(self):
        self.patches = [patch.object(runtime, 'TEST_SOURCE_SHA', TEST_SHA),
                        patch.object(runtime, 'TEST_DAEMON_ID', DAEMON)]
        for item in self.patches:
            item.start(); self.addCleanup(item.stop)

    def test_complete_fixture_contract_and_raw_pin(self):
        value = native()
        raw = (json.dumps(value) + '\n').encode()
        config = Mock()
        with patch.object(runtime, 'NATIVE_PROOF_SHA256', sha_bytes(raw)), \
             patch.object(runtime, 'private_bytes', return_value=raw):
            proof = runtime.qualification(config)
        self.assertEqual(proof['proof_sha256'], sha_bytes(raw))
        self.assertEqual(proof['rollback_mode'], 'application-retain-117-schema')
        self.assertNotIn('restore_succeeded', proof)
        config.pin.assert_called_once_with(runtime.NATIVE_PROOF, sha_bytes(raw))

    def test_changed_bytes_cannot_be_accepted_even_with_passed_flags(self):
        original = json.dumps(native()).encode()
        changed = native(); changed['retained_backend_pid'] = 43
        with patch.object(runtime, 'NATIVE_PROOF_SHA256', sha_bytes(original)), \
             patch.object(runtime, 'private_bytes', return_value=json.dumps(changed).encode()), \
             self.assertRaisesRegex(Denied, 'exact-transition-evidence-changed'):
            runtime.qualification()

    def test_both_actual_archive_validators_are_required_and_extra_helpers_deny(self):
        # Final TEST closure includes both the local wrapper and its strict
        # archive.py dependency. Omitting either leaves executed code unbound.
        for name in ('archive.py', 'image_local_archive.py'):
            value = native()
            value['test_code']['files'].pop(name)
            with self.subTest(missing=name), self.assertRaises(Denied):
                runtime.validate(value)
        value = native(); value['test_code']['files']['unexpected.py'] = 'sha256:' + 'a' * 64
        with self.assertRaises(Denied): runtime.validate(value)

    def test_schema_bindings_history_cases_and_cleanup_are_closed(self):
        mutations = [lambda v: v.update(schema='social-monitor-image-schema-TEST-v2'),
            lambda v: v['old'].update(provenance='ci', ci_run_id='42'),
            lambda v: v['old'].update(image_id='sha256:' + '1' * 64),
            lambda v: v['target'].update(ci_run_id='42'),
            lambda v: v['target'].update(manifest_sha256='sha256:' + '2' * 64),
            lambda v: v.update(history_after=v['history_before']),
            lambda v: v.update(daemon_id='other-daemon'),
            lambda v: v['test_code'].update(source_sha='d' * 40),
            lambda v: v['cases'].pop(), lambda v: v.update(cleanup_verified=False),
            lambda v: v.update(contention_observed=False),
            lambda v: v['worker']['workers'][0].update(sessions_absent_after_exit=False),
            lambda v: v['worker']['workers'][1].update(preliminary_empty_cleanup=False),
            lambda v: v['worker']['workers'][2]['drain_marker'].update(signal='SIGKILL'),
            lambda v: v['worker']['workers'][2].update(container_id=v['api_containers'][0]),
            lambda v: v.update(postgres_system_identifier='7688442011877063482')]
        for index, mutate in enumerate(mutations):
            value = copy.deepcopy(native()); mutate(value)
            with self.subTest(index=index), self.assertRaises(Denied):
                runtime.validate(value)


if __name__ == '__main__':
    unittest.main()
