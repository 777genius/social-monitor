from types import SimpleNamespace
import unittest
from unittest.mock import patch

from contract import Denied
from exact_migration_identity import IdentityLease


class IdentityTests(unittest.TestCase):
    def lease(self):
        return IdentityLease('a' * 24, 40001)

    def test_foreign_role_or_account_is_never_claimed(self):
        lease = self.lease()
        with patch.object(lease, 'sql', return_value='true|foreign'), self.assertRaises(Denied):
            lease.role_state()
        foreign = SimpleNamespace(pw_uid=40002, pw_gid=65534, pw_shell='/usr/sbin/nologin',
                                  pw_dir='/nonexistent', pw_gecos=lease.marker)
        with patch('exact_migration_identity.pwd.getpwnam', return_value=foreign), self.assertRaises(Denied):
            lease.account()

    def test_busy_identity_disables_login_and_refuses_removal(self):
        lease = self.lease()
        calls = []
        with patch.object(lease, 'role_state', return_value=True), \
             patch.object(lease, 'sql', side_effect=lambda db, query: calls.append((db, query))), \
             patch.object(lease, 'sessions', return_value=1), \
             patch.object(lease, 'command') as system, self.assertRaises(Denied):
            lease.cleanup()
        self.assertEqual(calls, [('postgres', f'ALTER ROLE {lease.role} NOLOGIN;')])
        system.assert_not_called()

    def test_existing_uid_process_refuses_before_user_creation(self):
        lease = self.lease()
        with patch.object(lease, 'account', return_value=None), \
             patch.object(lease, 'role_state', return_value=None), \
             patch.object(lease, 'sessions', return_value=0), \
             patch.object(lease, 'processes', return_value=[42]), \
             patch.object(lease, 'command') as system, self.assertRaises(Denied):
            lease.create()
        system.assert_not_called()

    def test_empty_recovery_is_idempotent(self):
        lease = self.lease()
        with patch.object(lease, 'role_state', return_value=None), \
             patch.object(lease, 'account', return_value=None), \
             patch.object(lease, 'command') as system:
            lease.cleanup()
        system.assert_not_called()

    def test_bad_uid_and_nonce_are_refused(self):
        for nonce, uid in [('a' * 24, True), ('../' * 8, 40001), ('a' * 24, 65534)]:
            with self.subTest(nonce=nonce, uid=uid), self.assertRaises(Denied):
                IdentityLease(nonce, uid)


if __name__ == '__main__':
    unittest.main()
