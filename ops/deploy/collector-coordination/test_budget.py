import unittest

from budget import PHASE_SECONDS, deadline, duration_deadline, eligible, verify_open_deadline
from policy import Refusal


class BudgetTests(unittest.TestCase):
    def test_partly_consumed_extra_cannot_start_unsafe_second_channel(self):
        end = deadline('social-monitor-telegram-extra.service', 1000000, 3601000000, 5000)
        self.assertEqual(end, 5900)
        self.assertFalse(eligible('tldrtech', end, 9000, 5000))
        self.assertTrue(eligible('tldrtech', 7000, 9000, 5000))

    def test_tick_deadline_also_bounds_full_native_phase(self):
        self.assertFalse(eligible('main', 20000, 5001, 5000))
        self.assertTrue(eligible('main', 20000, 5000 + PHASE_SECONDS['main'], 5000))

    def test_extra_inner_35minute_timeout_can_be_shorter_than_unit_budget(self):
        service=deadline('social-monitor-telegram-extra.service',1000000,1201000000,5000)
        inner=duration_deadline(35*60,1000000,1201000000,5000)
        self.assertTrue(eligible('tldrtech',service,10000,5000))
        self.assertFalse(eligible('tldrtech',min(service,inner),10000,5000))

    def test_rounded_monotonic_elapsed_never_adds_fractional_second(self):
        self.assertEqual(deadline('social-monitor-telegram-channel.service', 1, 2, 100), 2199)
        self.assertEqual(deadline('social-monitor-telegram-channel.service', 1, 3000000001, 100), 100)

    def test_preopen_credential_deadline_cannot_outlive_request_or_executor(self):
        verify_open_deadline('hiaimediaen', 700, 800, 900, 100)
        for credential, executor, tick in ((901, 800, 1000), (901, 1000, 900), (100, 800, 900)):
            with self.assertRaises(Refusal):
                verify_open_deadline('hiaimediaen', credential, executor, tick, 100)

    def test_unknown_service_and_nonmonotonic_observation_refuse(self):
        for unit, start, now in (('other.service', 1, 2),
                                 ('social-monitor-telegram-channel.service', 2, 1)):
            with self.assertRaises(Refusal):
                deadline(unit, start, now, 100)
