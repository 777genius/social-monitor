"""Synthetic CLI/subprocess boundaries; no installed adapter or host actions."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
from adapter_denial import CODES, VERBS, SCHEMA, failure, from_response, host_failure
from contract import Denied, canonical
from operator_adapter import REQUESTS

ROOT = Path(__file__).resolve().parent
BINDING = {'sha': 'a' * 40, 'ci_run_id': '123', 'archive_sha256': 'sha256:' + 'b' * 64,
           'image_id': 'sha256:' + 'c' * 64}
SECRET = 'TEST_PRIVATE_MARKER_DO_NOT_EMIT'


class AdapterDenialTests(unittest.TestCase):
    def test_closed_vocabulary_and_untrusted_errors(self):
        self.assertEqual(VERBS, frozenset(REQUESTS))
        self.assertLessEqual(CODES, set(json.loads((ROOT / 'host_denial_codes.json').read_text())))
        for error in (Denied(SECRET), RuntimeError(SECRET), Denied(['operator-ci-job'])):
            self.assertEqual(json.loads(failure('backup', error)),
                {'schema': SCHEMA, 'verb': 'backup', 'code': 'operator-denied'})
        self.assertEqual(failure(SECRET, Denied('operator-ci-job')), b'')

    def test_malformed_old_foreign_and_noncanonical_failures_stay_generic(self):
        valid = {'schema': SCHEMA, 'verb': 'backup', 'code': 'operator-info-time'}
        cases = [b'', b'{', canonical({**valid, 'secret': SECRET}),
                 canonical({**valid, 'verb': 'database'}), canonical({**valid, 'code': SECRET}),
                 b'{"schema":"' + SCHEMA.encode() + b'","verb":"backup","verb":"backup","code":"operator-info-time"}',
                 b'x' * 4097]
        for raw in cases:
            with self.subTest(raw=raw[:50]):
                self.assertEqual(host_failure(from_response('backup', 1, raw)), {'denied': 'host-adapter-failed'})
        for status in (0, 2, -9):
            self.assertEqual(host_failure(from_response('backup', status, canonical(valid))),
                             {'denied': 'host-adapter-failed'})

    def test_decoder_recursion_failure_retains_generic_denial(self):
        with mock.patch('adapter_denial.json.loads', side_effect=RecursionError()) as decode:
            error = from_response('backup', 1, b'{}')
        decode.assert_called_once()
        self.assertIs(type(error), Denied)
        self.assertEqual(str(error), 'host-adapter-failed')
        self.assertEqual(host_failure(error), {'denied': 'host-adapter-failed'})

    def test_real_adapter_cli_through_host_and_controller_nonzero(self):
        # Actual main -> stdout pipe/nonzero -> Host.command/evidence -> controller.main.
        # Only observation providers/config custody are synthetic; no production entrypoint runs.
        for verb, code in (('cohort-backend-release-evidence', 'operator-ci-job'),
                           ('database', 'operator-history-binding'), ('backup', 'operator-info-time'),
                           ('backup', SECRET)):
            with self.subTest(verb=verb, code=code), tempfile.TemporaryDirectory() as directory:
                cli = Path(directory) / 'TEST-adapter'
                cli.write_text(f'#!{sys.executable} -I\n' +
                    'import sys\nsys.dont_write_bytecode=True\n' +
                    f'sys.path.insert(0,{str(ROOT)!r})\nimport operator_adapter as a\n' +
                    'from contract import Denied, MACHINE\n' +
                    'a.private_bytes=lambda *args: MACHINE.encode()\na.load=lambda: None\n' +
                    f'def refused(*args):\n raise Denied({code!r})\n' +
                    f'a.dispatch=refused\nsys.stderr.write({SECRET!r})\nsys.exit(a.main())\n')
                cli.chmod(0o700)
                binding = dict(BINDING)
                if verb == 'cohort-backend-release-evidence':
                    binding.update(api_revision='d' * 40, worker_revision='d' * 40,
                                   non_target_snapshot_sha256='sha256:' + 'e' * 64)
                script = (f'import sys;sys.path.insert(0,{str(ROOT)!r})\n'
                    'import controller as c\nfrom host import Host\n'
                    f'config={{"adapter":{str(cli)!r},"state":{directory!r},"inbox":{directory!r}}}\n'
                    'c.trusted=lambda path:path\nc.load_config=lambda:config\n'
                    f'c.Controller.dispatch=lambda self,*args:self.host.evidence({verb!r},{binding!r})\n'
                    'sys.exit(c.main())\n')
                result = subprocess.run([sys.executable, '-I', '-B', '-c', script],
                    input=b'', capture_output=True, timeout=10)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertEqual(json.loads(result.stdout), {'denied': 'host-adapter-failed',
                    'adapter_failure': {'verb': verb, 'code': code if code in CODES else 'operator-denied'}})
                self.assertEqual(result.stderr, b'')
                self.assertNotIn(SECRET.encode(), result.stdout + result.stderr)


if __name__ == '__main__':
    unittest.main()
