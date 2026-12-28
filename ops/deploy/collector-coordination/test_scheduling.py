"""Source isolation, fair turns and budgets against the actual durable ledger."""
import unittest
import ledger_test_support as support
from ledger_test_support import NOW, OWNER, NATIVE
from policy import Refusal, Tick


class SchedulingTests(support.LedgerFixture, unittest.TestCase):
    def terminalize_unlaunched(self, tick, owner, at):
        claim = self.queue.claim(owner, tick.source, at, NATIVE, 1, 'b'*64)
        self.assertIsNotNone(claim)
        self.queue.recover_owner(claim['id'], at + 1, lambda _: True, NATIVE)
        self.queue.cancel(claim['id'], at + 2)

    def test_other_service_backlog_does_not_take_current_executors_turn(self):
        hia = self.tick('hiaimediaen', '2' * 32)
        self.tick('hiaimediaen', '3' * 32)
        mlrn = self.tick('machinelearningresearchnews', '4' * 32)
        tldr = self.tick('tldrtech', '5' * 32)
        hia_owner = dict(OWNER, unit='social-monitor-telegram-channel.service')
        extra_owner = dict(OWNER, unit='social-monitor-telegram-extra.service')
        self.assertIsNone(self.queue.claim(extra_owner, tldr.source, NOW + 1, NATIVE, 1, 'b'*64))
        self.terminalize_unlaunched(hia, hia_owner, NOW + 2)
        self.assertIsNotNone(self.queue.claim(hia_owner, hia.source, NOW + 6, NATIVE, 1, 'b'*64))
        second = self.queue.db.execute("SELECT id FROM tickets WHERE state='CLAIMED'").fetchone()['id']
        self.queue.recover_owner(second, NOW + 7, lambda _: True, NATIVE)
        self.queue.cancel(second, NOW + 8)
        self.terminalize_unlaunched(mlrn, extra_owner, NOW + 9)
        self.terminalize_unlaunched(tldr, extra_owner, NOW + 13)

    def test_separate_service_cursor_does_not_reset_extra_channel_turn(self):
        mlrn = self.tick('machinelearningresearchnews', '4' * 32)
        tldr = self.tick('tldrtech', '5' * 32)
        extra_owner = dict(OWNER, unit='social-monitor-telegram-extra.service')
        hia_owner = dict(OWNER, unit='social-monitor-telegram-channel.service')
        self.terminalize_unlaunched(mlrn, extra_owner, NOW + 1)
        self.tick('machinelearningresearchnews', '6' * 32)
        hia = self.tick('hiaimediaen', '7' * 32)
        self.terminalize_unlaunched(hia, hia_owner, NOW + 4)
        self.assertIsNone(self.queue.claim(extra_owner, mlrn.source, NOW + 7, NATIVE, 1, 'b'*64))
        claim = self.queue.claim(extra_owner, tldr.source, NOW + 8, NATIVE, 1, 'b'*64)
        self.assertEqual(claim['id'], tldr.identity)

    def test_legacy_cursor_is_used_only_for_its_service_group(self):
        self.queue.db.execute("INSERT INTO metadata(key,value) VALUES('last-telegram-source','machinelearningresearchnews')")
        self.tick('machinelearningresearchnews', '4' * 32)
        tldr = self.tick('tldrtech', '5' * 32)
        hia = self.tick('hiaimediaen', '6' * 32)
        hia_owner = dict(OWNER, unit='social-monitor-telegram-channel.service')
        extra_owner = dict(OWNER, unit='social-monitor-telegram-extra.service')
        self.terminalize_unlaunched(hia, hia_owner, NOW + 1)
        claim = self.queue.claim(extra_owner, tldr.source, NOW + 4, NATIVE, 1, 'b'*64)
        self.assertEqual(claim['id'], tldr.identity)

    def test_malformed_pending_source_still_refuses_claim(self):
        hia = self.tick('hiaimediaen', '6' * 32)
        other = self.tick('tldrtech', '5' * 32)
        self.queue.db.execute("UPDATE tickets SET source='invalid-source' WHERE id=?", (other.identity,))
        owner = dict(OWNER, unit='social-monitor-telegram-channel.service')
        with self.assertRaisesRegex(Refusal, 'queue-source-shape'):
            self.queue.claim(owner, hia.source, NOW + 1, NATIVE, 1, 'b'*64)
        self.assertEqual(self.queue.get(hia.identity)['state'], 'QUEUED')

    def test_main_is_reserved_without_changing_telegram_cursor(self):
        main = self.tick()
        self.tick('tldrtech', '2' * 32)
        self.terminalize_unlaunched(main, OWNER, NOW + 1)
        extra = dict(OWNER, unit='social-monitor-telegram-extra.service')
        self.assertIsNotNone(self.queue.claim(extra, 'tldrtech', NOW + 5, NATIVE, 1, 'b'*64))

    def test_wrong_executor_cannot_claim_another_service_source(self):
        self.tick('hiaimediaen')
        with self.assertRaises(Refusal):self.queue.claim(OWNER, 'hiaimediaen', NOW + 1, NATIVE, 1, 'b'*64)

    def test_insufficient_executor_or_tick_budget_is_durable_deferral(self):
        tick = self.tick()
        self.assertIsNone(self.queue.claim(dict(OWNER, deadline=NOW+2), 'main', NOW+1, NATIVE, 2, 'b'*64))
        self.assertEqual(self.queue.get(tick.identity)['reason'], 'executor-deadline')
        self.assertIsNone(self.queue.claim(OWNER, 'main', NOW+1, NATIVE, 900, 'b'*64))
        row = self.queue.get(tick.identity)
        self.assertEqual((row['state'], row['reason']), ('QUEUED', 'request-deadline'))

    def test_conflicting_duplicate_does_not_replace_original_or_release_unknown(self):
        tick = self.tick()
        changed = Tick(tick.invocation, tick.source, NOW, NOW+901, 'b'*64)
        row = self.queue.enqueue(changed, NOW+1)
        self.assertEqual((row['id'], row['deadline'], row['state']), (tick.identity, NOW+900, 'UNKNOWN'))
        self.assertIsNone(self.queue.claim(OWNER, 'main', NOW+2, NATIVE, 1, 'b'*64))
