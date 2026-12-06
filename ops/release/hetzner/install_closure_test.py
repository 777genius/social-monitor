"""Materialize only TEST assets; never invoke install(), accounts, venv or sudo."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import install
import operator_adapter


# Import real staged modules in an isolated interpreter, including local imports
# deferred inside functions. The catalog identifies local module names only;
# no checkout path is available as an import fallback.
IMPORT_CLOSURE = """import ast,importlib,json,sys
from pathlib import Path
root=Path(sys.argv[1]).resolve()
catalog=set(json.loads(sys.argv[2]))
boundaries=set(json.loads(sys.argv[3]))
sys.path.insert(0,str(root))
visited=set()
def visit(name):
 if name in visited:return
 module=importlib.import_module(name)
 path=Path(module.__file__).resolve()
 assert path.parent==root,'non-staged-module'
 visited.add(name)
 if name in boundaries:return
 for node in ast.walk(ast.parse(path.read_bytes())):
  names=([alias.name.split('.')[0] for alias in node.names] if isinstance(node,ast.Import)
    else [node.module.split('.')[0]] if isinstance(node,ast.ImportFrom) and node.module else [])
  for dependency in names:
   if dependency in catalog:visit(dependency)
try:
 for entrypoint in ('operator_github','evidence'):visit(entrypoint)
except ModuleNotFoundError as error:
 print(json.dumps({'status':'missing-local-dependency','module':error.name}))
 raise SystemExit(78)
print(json.dumps({'status':'staged-import-closure-complete','modules':sorted(visited)}))
"""


class FreshInstallImportClosure(unittest.TestCase):
    def probe(self, omitted=None, boundaries=()):
        source = Path(__file__).parent
        names = install.BASE_FILES + install.OPERATOR_FILES
        catalog = sorted(p.stem for p in source.glob('*.py'))
        with tempfile.TemporaryDirectory(prefix='TEST-release-fresh-import-') as directory:
            stage = Path(directory)
            for name in names:
                # Hyphenated executable assets (for example x-launch-guard.py)
                # have separate source mapping and are not Python import modules.
                if name.endswith('.py') and Path(name).stem.isidentifier() and name != omitted:
                    install.write_new(stage / name, (source / name).read_bytes(), 0o644)
            result = subprocess.run([sys.executable, '-I', '-B', '-c', IMPORT_CLOSURE,
                                     str(stage), json.dumps(catalog), json.dumps(boundaries)], capture_output=True,
                                    timeout=10, env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'})
        return result

    def test_fresh_roster_imports_complete_real_producer_consumer_local_closure(self):
        result = self.probe()
        self.assertEqual(result.returncode, 0, (result.stdout + result.stderr).decode())
        value = json.loads(result.stdout)
        self.assertEqual(value['status'], 'staged-import-closure-complete')
        self.assertGreater(len(value['modules']), 3)
        self.assertIn('hn823_release_profile', value['modules'])

    def test_old_roster_omission_fails_real_deferred_dependency_import(self):
        result = self.probe(omitted='hn823_release_profile.py')
        self.assertEqual(result.returncode, 78, result.stderr.decode())
        self.assertEqual(json.loads(result.stdout), {
            'status': 'missing-local-dependency', 'module': 'hn823_release_profile'})

    def test_backend_import_closure_is_inside_adapter_custody_roster(self):
        # operator_config.load imports the adapter's MODULES data for pinning.
        # Its unrelated request dispatcher is outside backend metadata closure.
        result = self.probe(boundaries=('operator_adapter',))
        self.assertEqual(result.returncode, 0, (result.stdout + result.stderr).decode())
        required = set(json.loads(result.stdout)['modules'])
        self.assertFalse(required - set(operator_adapter.MODULES),
                         'backend imports outside startup custody: ' +
                         ', '.join(sorted(required - set(operator_adapter.MODULES))))


if __name__ == '__main__':unittest.main()
