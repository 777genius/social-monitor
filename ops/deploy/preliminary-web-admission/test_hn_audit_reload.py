import json
import unittest
from unittest.mock import patch
from admission import Refusal, transform
from install import digest
import hn_audit_reload as update
import hn_audit_admission as policy
from test_admission import FIXTURE

class HnReloadComponentTests(unittest.TestCase):
    def test_nginx_prepare_changes_only_config_and_its_optional_guard(self):
        old = transform(FIXTURE)
        candidate = policy.nginx(old)
        basic = b'test "$(sha256sum /run/secrets/admin.htpasswd)" = ' + b'b' * 64 + b'\n'
        guard = ('test "$(sha256sum /etc/nginx/conf.d/default.conf)" = ' + digest(old) + '\n').encode()
        def pin(path):
            return {'path': path, 'sha256': digest(old), 'identity': [1, 2]}, old if path == update.CONFIG else basic + guard
        with patch.object(update, 'pin', side_effect=pin):
            specs, originals, candidates = update.Nginx.prepare(digest(old), 1, 2)
            self.assertEqual(set(specs), {'config', 'entrypoint'})
            self.assertEqual(candidates['config'], candidate)
            self.assertEqual(candidates['entrypoint'], basic + guard.replace(digest(old).encode(), digest(candidate).encode()))
            self.assertEqual(originals['entrypoint'], basic + guard)
            with self.assertRaises(Refusal):update.Nginx.prepare('0' * 64, 1, 2)
        with patch.object(update, 'pin', side_effect=lambda path: (
          {'path': path, 'sha256': digest(old), 'identity': [1, 2]}, old if path == update.CONFIG else basic)):
            self.assertEqual(set(update.Nginx.prepare(digest(old), 1, 2)[0]), {'config'})

    def test_reload_commands_are_finite_without_compose_or_credentials(self):
        with patch.object(update, 'run', return_value=b'') as run:
            update.Nginx.reload();update.Caddy.reload()
        self.assertEqual([c.args[0] for c in run.call_args_list], [
          ['docker', 'exec', update.CONTAINER, 'nginx', '-s', 'reload'],
          ['systemctl', 'reload', 'caddy.service']])

    def test_nginx_requires_live_process_and_existing_readonly_mounts(self):
        mounts = [{'Source': update.CONFIG, 'Destination': '/etc/nginx/conf.d/default.conf', 'RW': False},
          {'Source': update.BOOTSTRAP, 'Destination': '/run/bootstrap/frontend-entrypoint.sh', 'RW': False}]
        raw = ('a' * 64 + '|sha256:' + 'b' * 64 + '|running|123|synthetic-start|0|' + json.dumps(mounts)).encode()
        with patch.object(update, 'run', return_value=raw):self.assertEqual(update.Nginx.identity(), raw)
        mounts[0]['RW'] = True
        bad = raw.split(b'|', 6)[:6] + [json.dumps(mounts).encode()]
        for value in (b'|'.join(bad), raw.replace(b'|running|', b'|exited|'), b''):
            with patch.object(update, 'run', return_value=value), self.assertRaises(Refusal):update.Nginx.identity()

    def test_caddy_requires_existing_active_pid_and_start_identity(self):
        good = b'ActiveState=active\nMainPID=123\nExecMainStartTimestampMonotonic=456\n'
        with patch.object(update, 'run', return_value=good):self.assertEqual(update.Caddy.identity(), good)
        for bad in (good.replace(b'MainPID=123', b'MainPID=0'), good.replace(b'active', b'failed')):
            with patch.object(update, 'run', return_value=bad), self.assertRaises(Refusal):update.Caddy.identity()

    def test_active_nginx_bind_must_contain_exact_source_bytes(self):
        good = ('a' * 64 + '  /etc/nginx/conf.d/default.conf\n').encode()
        with patch.object(update, 'run', return_value=good):update.Nginx.active_config('a' * 64)
        with patch.object(update, 'run', return_value=good), self.assertRaisesRegex(Refusal, 'active-source-diverged'):
            update.Nginx.active_config('b' * 64)
