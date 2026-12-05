import unittest
from admission import Refusal
from bootstrap import retarget
from test_install import bootstrap_fixture


class BootstrapTests(unittest.TestCase):
    def test_backup_filename_operand_is_never_retargeted(self):
        backup = (f'test "$(sha256sum /etc/nginx/conf.d/default.conf.backup | cut -d " " -f1)" = {"c" * 64}\n').encode()
        source = bootstrap_fixture('a' * 64) + backup
        changed = retarget(source, 'a' * 64, 'b' * 64, 'c' * 64, 'd' * 64)
        self.assertIn(backup, changed)
        self.assertEqual(changed, source.replace(b'a' * 64, b'b' * 64))

    def test_only_exact_basic_comparison_changes_other_guards_preserved(self):
        source = bootstrap_fixture('a' * 64) + b'test retained-unrelated-guard = retained-unrelated-guard\n'
        changed = retarget(source, 'a' * 64, 'b' * 64, 'c' * 64, 'd' * 64)
        self.assertEqual(changed, source.replace(b'a' * 64, b'b' * 64))

    def test_optional_nginx_digest_guard_is_updated_and_retained(self):
        source = bootstrap_fixture('a' * 64) + (f'test "$(sha256sum /etc/nginx/conf.d/default.conf | cut -d " " -f1)" = {"c" * 64}\n').encode()
        changed = retarget(source, 'a' * 64, 'b' * 64, 'c' * 64, 'd' * 64)
        self.assertEqual(changed, source.replace(b'a' * 64, b'b' * 64).replace(b'c' * 64, b'd' * 64))

    def test_changed_or_missing_source_guard_refuses(self):
        source = bootstrap_fixture('a' * 64)
        for candidate in (source.replace(b'a' * 64, b'e' * 64), source.replace(b'test "$(sha256sum', b'# test "$(sha256sum'),
                          source + source.splitlines(keepends=True)[2], source.replace(b'install -m', b'echo -m')):
            with self.assertRaises(Refusal):
                retarget(candidate, 'a' * 64, 'b' * 64, 'c' * 64, 'd' * 64)
