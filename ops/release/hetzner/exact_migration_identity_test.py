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
        with patch.object(lease, 'require_sql_quiescent'), \
             patch.object(lease, 'role_state', return_value=True), \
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
        with patch.object(lease, 'require_sql_quiescent'), \
             patch.object(lease, 'role_state', return_value=None), \
             patch.object(lease, 'account', return_value=None), \
             patch.object(lease, 'command') as system:
            lease.cleanup()
        system.assert_not_called()

    def test_sql_runs_psql_directly_as_postgres_with_lease_marker(self):
        lease = self.lease()
        account = SimpleNamespace(pw_uid=101, pw_gid=102)
        with patch('exact_migration_identity.pwd.getpwnam', return_value=account) as lookup, \
             patch('exact_migration_identity.os.getgrouplist', return_value=[102, 103]), \
             patch('exact_migration_identity.subprocess.run',
                   return_value=SimpleNamespace(returncode=0, stdout='0\n')) as run:
            self.assertEqual(lease.sql('postgres', 'SELECT 0;'), '0')
        lookup.assert_called_once_with('postgres')
        self.assertEqual(run.call_args.args[0], ['/usr/bin/psql', '-X', '-qAt', '-v',
                                                'ON_ERROR_STOP=1', '-d', 'postgres'])
        options = run.call_args.kwargs
        self.assertEqual((options['user'], options['group'], options['extra_groups']), (101, 102, [102, 103]))
        self.assertEqual(options['env']['PGAPPNAME'], lease.marker)
        self.assertEqual(options['env']['PGOPTIONS'], '-c default_transaction_read_only=off')
        self.assertEqual(options['timeout'], 60)

    def test_readonly_observer_uses_the_same_peer_boundary_without_write_default(self):
        account = SimpleNamespace(pw_uid=101, pw_gid=102)
        with patch('exact_migration_identity.pwd.getpwnam', return_value=account), \
             patch('exact_migration_identity.os.getgrouplist', return_value=[102]), \
             patch('exact_migration_identity.subprocess.run',
                   return_value=SimpleNamespace(returncode=0, stdout='{}\n')) as run:
            IdentityLease.command(['/usr/bin/psql'], data='BEGIN READ ONLY; SELECT 1; ROLLBACK;',
                                  application_name='social-monitor-d5-target-publication-observer', read_only=True)
        self.assertEqual(run.call_args.kwargs['env']['PGOPTIONS'], '-c default_transaction_read_only=on')
        self.assertEqual(run.call_args.kwargs['user'], 101)

    def test_cleanup_refuses_pending_or_unproven_sql_backend(self):
        lease = self.lease()
        for count in ('1', '', 'invalid'):
            with self.subTest(count=count), patch.object(lease, 'sql', return_value=count) as sql, \
                 patch.object(lease, 'role_state') as role, patch.object(lease, 'account') as account, \
                 patch.object(lease, 'command') as system, self.assertRaisesRegex(Denied, 'identity-busy'):
                lease.cleanup()
            sql.assert_called_once_with('postgres', 'SELECT count(*) FROM pg_stat_activity '
                                        f"WHERE application_name = '{lease.marker}' AND pid <> pg_backend_pid();")
            role.assert_not_called()
            account.assert_not_called()
            system.assert_not_called()

    def test_bad_uid_and_nonce_are_refused(self):
        for nonce, uid in [('a' * 24, True), ('../' * 8, 40001), ('a' * 24, 65534)]:
            with self.subTest(nonce=nonce, uid=uid), self.assertRaises(Denied):
                IdentityLease(nonce, uid)


if __name__ == '__main__':
    unittest.main()
