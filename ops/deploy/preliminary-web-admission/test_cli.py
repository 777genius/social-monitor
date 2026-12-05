from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


class IsolatedCliTests(unittest.TestCase):
    def test_entrypoints_help_under_isolated_python_with_no_cwd_imports(self):
        root = Path(__file__).resolve().parent
        with tempfile.TemporaryDirectory(prefix='TEST-preliminary-cli-') as directory:
            for script in ('install.py', 'recover.py', 'preflight.py', 'caddy_admission.py', 'public_reader_admission.py'):
                with self.subTest(script=script):
                    result = subprocess.run([sys.executable, '-I', '-B', str(root / script), '--help'],
                                            cwd=directory, env={'PATH': '/usr/bin:/bin'},
                                            capture_output=True, timeout=10)
                    self.assertEqual(result.returncode, 0, result.stderr.decode())
                    self.assertIn(b'--output', result.stdout)
