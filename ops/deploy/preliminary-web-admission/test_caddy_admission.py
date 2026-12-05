import unittest
from admission import Refusal
from caddy_admission import MARKER, transform

GUARD = '  @non_read {\n    not method GET HEAD OPTIONS\n  }'
PUBLIC = 'http://social-monitor.app:8082 {\n' + GUARD + '\n  respond @non_read "Method Not Allowed" 405\n  reverse_proxy 127.0.0.1:8083\n}\n'
ADMIN = 'http://admin.social-monitor.app:8082 {\n' + GUARD + '\n  respond @non_read "Method Not Allowed" 405\n  reverse_proxy 127.0.0.1:8083\n}\n'
FIXTURE = ('{\n  admin off\n  auto_https off\n}\n' + PUBLIC + ADMIN).encode()


class CaddyTransformTests(unittest.TestCase):
    def test_only_admin_guard_changes_public_and_other_bytes_preserved(self):
        changed = transform(FIXTURE).decode()
        self.assertIn(PUBLIC, changed)
        self.assertIn(MARKER, changed)
        self.assertEqual(changed.count('reverse_proxy 127.0.0.1:8083'), 2)
        self.assertEqual(changed.count('respond @non_read "Method Not Allowed" 405'), 2)

    def test_replay_changed_guard_and_wrong_host_refuse(self):
        for source in (transform(FIXTURE), FIXTURE.replace(b'GET HEAD OPTIONS', b'GET HEAD'),
                       FIXTURE.replace(b'admin.social-monitor.app', b'admin.social-monitor.app.invalid')):
            with self.assertRaises(Refusal):transform(source)

    def test_shared_public_or_alias_admin_site_refuses(self):
        for address in (b'http://admin.social-monitor.app:8082, http://social-monitor.app:8082',
                        b'http://admin.social-monitor.app:8082, http://alias.invalid:8082'):
            with self.assertRaisesRegex(Refusal, 'must-be-exclusive'):
                transform(FIXTURE.replace(b'http://admin.social-monitor.app:8082', address))
