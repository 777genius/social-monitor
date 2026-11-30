import json
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from contract import Denied
import operator_restore as restore
from exact_migration_policy import CI_RUN, TARGET


class RestoreProofTests(unittest.TestCase):
    def setUp(self):
        self.config = SimpleNamespace(core={'backup_max_age_seconds': 86400,
            'backup_identity': {'system_identifier': '1234567890123456789'}},
            recheck=lambda: None)
        self.binding = {'sha': TARGET, 'ci_run_id': CI_RUN}
        self.now = 1795897069 + 30
        self.rows = [{'MESSAGE': message, '_SYSTEMD_UNIT': restore.UNIT,
            '_SYSTEMD_INVOCATION_ID': restore.INVOCATION, '_UID': '0', '_PID': '42',
            '__REALTIME_TIMESTAMP': str(1795897066000000 + i * 1_000_000)}
            for i, message in enumerate(restore.MESSAGES)]

    def run_proof(self, rows=None, *, binding=None, now=None, unit=None, script=None):
        raw = b'\n'.join(json.dumps(value).encode() for value in (rows if rows is not None else self.rows))
        class Runner:
            def run(self, args, **kwargs):
                return raw if 'journalctl' in args[0] else (unit or
                    b'Result=success\nExecMainStatus=0\nActiveState=inactive\n')
        with patch.object(restore, 'private_bytes', return_value=b'fixture'), \
             patch.object(restore, 'sha_bytes', return_value=script or restore.SCRIPT_SHA):
            return restore.proof(self.config, Runner(), binding or self.binding, self.now if now is None else now)

    def test_existing_restore_proof_is_bounded_and_stable(self):
        proof = self.run_proof()
        self.assertEqual(proof['backup_id'], restore.BACKUP)
        self.assertTrue(proof['legacy_sql_compatible'])
        self.assertNotIn('old_runtime_compatible', proof)
        self.assertEqual(proof['proof_sha256'], self.run_proof()['proof_sha256'])

    def test_wrong_target_or_script_is_rejected(self):
        with self.assertRaises(Denied):
            self.run_proof(binding={'sha': 'invalid', 'ci_run_id': CI_RUN})
        with self.assertRaises(Denied):
            self.run_proof(script='sha256:' + 'f' * 64)

    def test_missing_duplicate_foreign_or_reordered_messages_rejected(self):
        for rows in (self.rows[:-1], self.rows + [self.rows[-1]],
                     [self.rows[1], self.rows[0], self.rows[2]],
                     [self.rows[0], {**self.rows[1], '_PID': '43'}, self.rows[2]],
                     [self.rows[0], {**self.rows[1], '_UID': '1000'}, self.rows[2]]):
            with self.subTest(rows=rows), self.assertRaises(Denied):
                self.run_proof(rows)

    def test_failed_unit_or_stale_proof_is_rejected(self):
        with self.assertRaises(Denied):
            self.run_proof(unit=b'Result=failed\nExecMainStatus=1\nActiveState=inactive\n')
        with self.assertRaises(Denied):
            self.run_proof(now=self.now + 86401)


if __name__ == '__main__':
    unittest.main()
