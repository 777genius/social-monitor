"""Closed native command contract, using synthetic readonly command responses."""
import unittest
from unittest.mock import patch
from closure import verified
from policy import Refusal
ATTEMPT = '20261205T040000Z-11111111-1111-4111-8111-111111111111'


class ClosureTests(unittest.TestCase):
    def command(self,args,timeout):
        if args[0].endswith('generation-fence'):
            self.assertEqual(args[1],'history-role-closed');return 'social_monitor_collection_v2'
        if args[0].endswith('docker'):
            self.assertEqual(args[1:4],['container','ls','-a']);return ''
        if args[0].endswith('systemctl'):
            self.assertEqual(args[1],'show');return 'ActiveState=inactive\nJob=0'
        self.assertEqual(args[-2:],["validate-terminal",ATTEMPT]);return 'TELEGRAM_TERMINAL_VALIDATED'

    def test_only_existing_readonly_commands_and_tg_validator(self):
        with patch('closure.command',side_effect=self.command) as command:
            self.assertTrue(verified({'attempt':ATTEMPT,'source':'hiaimediaen'}))
            self.assertEqual(command.call_count,5)

    def test_pending_watchdog_and_present_container_refuse(self):
        def changed(args,timeout):
            if args[0].endswith('systemctl'):return 'ActiveState=activating\nJob=123'
            return self.command(args,timeout)
        with patch('closure.command',side_effect=changed),self.assertRaises(Refusal):
            verified({'attempt':ATTEMPT,'source':'main'})
