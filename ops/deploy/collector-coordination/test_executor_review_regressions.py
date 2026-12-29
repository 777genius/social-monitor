"""PID reuse and malformed manager evidence must not borrow LIVE authority."""
from pathlib import Path
import unittest
from unittest.mock import patch
import executor
from policy import Refusal
from test_executor import BOOT, UNIT, snapshot


class ReviewRegressionTests(unittest.TestCase):
    def test_birth_field22_is_independent_of_uid_and_vsize(self):
        tail = ['S', '1'] + ['0'] * 17 + ['987', '654321']
        with patch.object(Path, 'read_bytes', return_value=b'100 (nonroot ) name) ' + ' '.join(tail).encode()) as read:
            self.assertEqual(executor.process_birth(100)['start_ticks'], '987')
            self.assertEqual(read.call_count, 1)
        with patch.object(executor, 'process_birth', return_value={'pid':100,'ppid':1,'start_ticks':'987'}), patch.object(Path, 'read_text', return_value='Uid:\t1000\t1000\t1000\t1000\n'):
            with self.assertRaisesRegex(Refusal, 'executor-process-owner'):
                executor.process(100)

    def test_deadproof_reads_birth_without_live_root_gate(self):
        props, chain = snapshot()
        owner = executor.observe_snapshot(UNIT, props, chain, BOOT, 2000000, 10000)
        for actual, expected in [('21', True), ('20', False)]:
            with patch.object(Path, 'read_text', return_value=BOOT), patch.object(executor, 'process_birth', return_value={'start_ticks':actual}), patch.object(executor, 'process', side_effect=AssertionError('LIVE reader forbidden')):
                self.assertEqual(executor.exact_owner_dead(owner), expected)
        with patch.object(Path, 'read_text', return_value=BOOT), patch.object(executor, 'process_birth', side_effect=PermissionError):
            with self.assertRaises(PermissionError):executor.exact_owner_dead(owner)

    def test_empty_missing_negative_and_nonnumeric_manager_fields_refuse(self):
        for key in ('MainPID', 'InactiveExitTimestampMonotonic'):
            for value in ('', '-1', 'abc', None):
                props, chain = snapshot()
                if value is None:del props[key]
                else:props[key] = value
                with self.subTest(key=key,value=value), self.assertRaisesRegex(Refusal, 'executor-manager-shape'):
                    executor.observe_snapshot(UNIT, props, chain, BOOT, 2000000, 10000)
