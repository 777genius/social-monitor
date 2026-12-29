"""Round2 storage, fair eligibility and protected-UNKNOWN regressions."""
import sqlite3
import unittest

from ledger_test_support import LedgerFixture, NOW, OWNER
from policy import Refusal, Tick


class LedgerRound2Tests(LedgerFixture,unittest.TestCase):
    def test_sqlite_automatic_rollback_keeps_original_full_error(self):
        self.queue.db.execute('CREATE TABLE TEST_full(value BLOB)')
        pages=self.queue.db.execute('PRAGMA page_count').fetchone()[0]
        self.queue.db.execute(f'PRAGMA max_page_count={pages+1}')
        with self.assertRaises(sqlite3.OperationalError) as caught:
            with self.queue.transaction():self.queue.db.execute('INSERT INTO TEST_full VALUES(zeroblob(262144))')
        self.assertEqual(caught.exception.sqlite_errorcode,sqlite3.SQLITE_FULL)
        self.assertFalse(self.queue.db.in_transaction)

    def test_request_unfit_next_source_cannot_block_fitting_other_source(self):
        unfit=Tick('1'*32,'hiaimediaen',NOW,NOW+99,'b'*64)
        fit=Tick('2'*32,'tldrtech',NOW,NOW+800,'b'*64)
        for tick in (unfit,fit):self.queue.enqueue(tick,NOW)
        owner=dict(OWNER,unit='social-monitor-telegram-extra.service')
        row=self.queue.claim(owner,'tldrtech',NOW+1,lambda:True,100,'b'*64)
        self.assertIsNotNone(row);self.assertEqual(row['id'],fit.identity)
        self.assertEqual(self.queue.get(unfit.identity)['state'],'QUEUED')

    def test_old_unfit_head_does_not_hide_later_fitting_tick_of_same_source(self):
        unfit=Tick('1'*32,'hiaimediaen',NOW-1,NOW+99,'b'*64)
        fit=Tick('2'*32,'hiaimediaen',NOW,NOW+800,'b'*64)
        for tick in (unfit,fit):self.queue.enqueue(tick,NOW)
        owner=dict(OWNER,unit='social-monitor-telegram-channel.service')
        row=self.queue.claim(owner,'hiaimediaen',NOW+1,lambda:True,100,'b'*64)
        self.assertIsNotNone(row);self.assertEqual(row['id'],fit.identity)

    def protected(self,reason,action):
        tick,row,binding=self.running();receipt=self.receipt(binding)
        if reason=='legacy-unknown-no-replay':self.queue.legacy_unknown(tick,'f'*64,NOW+4)
        else:self.queue.enqueue(Tick(tick.invocation,tick.source,NOW,tick.deadline+1,'b'*64),NOW+4)
        if action=='cancel':self.queue.cancel(tick.identity,NOW+5)
        else:self.queue.recover_owner(tick.identity,NOW+5,lambda _:True,lambda:True)
        self.assertEqual((self.queue.get(tick.identity)['state'],self.queue.get(tick.identity)['reason']),('UNKNOWN',reason))
        with self.assertRaisesRegex(Refusal,'reconcile-legacy-or-contradictory-unknown'):
            self.queue.reconcile_terminal(tick.identity,receipt,NOW+6,lambda _:True,lambda:True,lambda *_:True)
        next_tick=Tick('2'*32,'main',NOW,NOW+1800,'b'*64);self.queue.enqueue(next_tick,NOW+6)
        self.assertEqual(self.queue.get(next_tick.identity)['state'],'QUEUED')
        self.assertGreater(next_tick.deadline,NOW+7)
        self.assertIsNone(self.queue.claim(OWNER,'main',NOW+7,lambda:True,1,'b'*64))

    def test_cancel_preserves_legacy_unknown(self):self.protected('legacy-unknown-no-replay','cancel')

    def test_owner_recovery_preserves_legacy_unknown(self):self.protected('legacy-unknown-no-replay','recover')

    def test_cancel_preserves_duplicate_conflict_unknown(self):self.protected('duplicate-trigger-conflict','cancel')

    def test_owner_recovery_preserves_duplicate_conflict_unknown(self):self.protected('duplicate-trigger-conflict','recover')
