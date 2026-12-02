import base64
import hashlib
import importlib.util
import io
from pathlib import Path
import tarfile
import unittest

SCRIPT = Path(__file__).with_name('rebuild-security-vendors.py')
spec = importlib.util.spec_from_file_location('security_vendors', SCRIPT)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def synthetic_archive(name='package/package.json'):
    content = b'{"name":"fixture","version":"1.0.0"}\n'
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode='w:gz') as archive:
        entry = tarfile.TarInfo(name)
        entry.size = len(content)
        archive.addfile(entry, io.BytesIO(content))
    return out.getvalue()


def invoke(source, patch=b''):
    sri = 'sha512-' + base64.b64encode(hashlib.sha512(source).digest()).decode()
    return module.rebuild(source, patch, sri, hashlib.sha256(patch).hexdigest(), 'fixture', '1.0.0')


class SecurityVendorRebuildTest(unittest.TestCase):
    def test_real_forks_rebuild_to_exact_committed_bytes_twice(self):
        module.main([])
        module.main([])

    def test_tampered_source_and_patch_are_rejected(self):
        source = synthetic_archive()
        sri = 'sha512-' + base64.b64encode(hashlib.sha512(source).digest()).decode()
        with self.assertRaisesRegex(ValueError, 'integrity'):
            module.rebuild(source + b'x', b'', sri, hashlib.sha256(b'').hexdigest(), 'fixture', '1.0.0')
        with self.assertRaisesRegex(ValueError, 'integrity'):
            module.rebuild(source, b'tampered', sri, hashlib.sha256(b'').hexdigest(), 'fixture', '1.0.0')

    def test_untrusted_archive_paths_fail_closed(self):
        for path in ('../escape', '/tmp/escape', 'package/../escape'):
            with self.subTest(path=path), self.assertRaisesRegex(ValueError, 'unsafe'):
                invoke(synthetic_archive(path))

    def test_noncanonical_and_duplicate_archive_paths_fail_closed(self):
        for path in ('package//package.json', 'package/./package.json',
                     'package/dir/../package.json', 'package\\package.json'):
            with self.subTest(path=path), self.assertRaisesRegex(ValueError, 'unsafe'):
                invoke(synthetic_archive(path))
        out = io.BytesIO()
        content = b'{"name":"fixture","version":"1.0.0"}\n'
        with tarfile.open(fileobj=out, mode='w:gz') as archive:
            for name in ('package/package.json', 'package/package.json'):
                entry = tarfile.TarInfo(name)
                entry.size = len(content)
                archive.addfile(entry, io.BytesIO(content))
        with self.assertRaisesRegex(ValueError, 'unsafe'):
            invoke(out.getvalue())

    def test_symlink_entries_and_patch_target_escape_fail_closed(self):
        out = io.BytesIO()
        with tarfile.open(fileobj=out, mode='w:gz') as archive:
            entry = tarfile.TarInfo('package/link')
            entry.type = tarfile.SYMTYPE
            entry.linkname = '../outside'
            archive.addfile(entry)
        with self.assertRaisesRegex(ValueError, 'unsafe'):
            invoke(out.getvalue())
        patch = b'--- a/package/../../escape\n+++ b/package/../../escape\n@@ -1 +1 @@\n-a\n+b\n'
        with self.assertRaisesRegex(ValueError, 'target'):
            invoke(synthetic_archive(), patch)

    def test_context_mismatch_fails_even_with_matching_patch_hash(self):
        patch = b'--- a/package/package.json\n+++ b/package/package.json\n@@ -1 +1 @@\n-not-present\n+changed\n'
        with self.assertRaisesRegex(ValueError, 'context'):
            invoke(synthetic_archive(), patch)

    def test_lock_integrity_and_exact_local_override_are_enforced(self):
        artifact = b'synthetic fixture'
        name, version, target = 'fixture', '1.0.0', 'fixture.tgz'
        ref = 'file:vendor/' + target
        sri = 'sha512-' + base64.b64encode(hashlib.sha512(artifact).digest()).decode()
        manifest = {'devDependencies': {name: ref}, 'overrides': {name: '$' + name}}
        lock = {'packages': {'': {'devDependencies': {name: ref}},
          'node_modules/' + name: {'version': version, 'resolved': ref, 'integrity': sri}}}
        module.verify_lock(manifest, lock, name, version, target, artifact)
        lock['packages']['node_modules/' + name]['integrity'] = 'sha512-incorrect'
        with self.assertRaisesRegex(ValueError, 'lock'):
            module.verify_lock(manifest, lock, name, version, target, artifact)
        lock['packages']['node_modules/' + name]['integrity'] = sri
        manifest['overrides'][name] = version
        with self.assertRaisesRegex(ValueError, 'lock'):
            module.verify_lock(manifest, lock, name, version, target, artifact)

    def test_zero_context_insert_delete_and_new_offset(self):
        files = {'package/a': b'one\ntwo\nthree\n'}
        patch = (b'--- a/package/a\n+++ b/package/a\n@@ -1,0 +2 @@\n+insert\n'
                 b'@@ -3 +3,0 @@\n-three\n')
        self.assertEqual(module.apply_patch(files.copy(), patch)['package/a'], b'one\ninsert\ntwo\n')
        with self.assertRaisesRegex(ValueError, 'offset'):
            module.apply_patch(files.copy(), patch.replace(b'+2 @@', b'+9 @@'))

    def test_output_is_deterministic_and_readable_gzip(self):
        source = synthetic_archive()
        first, second = invoke(source), invoke(source)
        self.assertEqual(first, second)
        with tarfile.open(fileobj=io.BytesIO(first), mode='r:gz') as archive:
            self.assertEqual(archive.extractfile('package/package.json').read(), b'{"name":"fixture","version":"1.0.0"}\n')


if __name__ == '__main__':
    unittest.main()
