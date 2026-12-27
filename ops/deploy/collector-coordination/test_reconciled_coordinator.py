"""Regression: the native partial reconciliation must unblock its bound ticket."""
import unittest
from pathlib import Path
from unittest.mock import patch

import coordinator
import ledger_test_support as support
from policy import Refusal
from terminal_evidence import digest


class FakeRecord:
    def __init__(self, entries):
        self.path=Path('/synthetic-attempt')
        self.entries=entries

    def read(self, name, with_mtime=False):
        value=self.entries[name]
        return (value, support.NOW+4) if with_mtime else value


class ReconciledCoordinatorTest(support.LedgerFixture, unittest.TestCase):
    def evidence(self, binding):
        artifact=binding['artifact']
        started=(f'STARTED mode=current-slot date=2026-12-05 artifact={artifact} '
                 'before=10,10 slot=04\n').encode()
        binding['started_sha256']=digest(started)
        failed=(f'FAILED_POSSIBLE_WRITES mode=current-slot date=2026-12-05 artifact={artifact} '
                'collector_exit=1 exit=1 before=10,10 after=12,12 slot=04\n').encode()
        native=(f'PARTIAL id={binding["attempt"]} state_sha256={digest(failed)} '
                f'artifact_sha256={"f"*64} evidence_sha256={"e"*64} '
                f'fired_sha256={"a"*64} watchdog_at=2026-12-05T04:31:00Z '
                'role_closed=1 container_absent=1 before=10,10 after=12,12 '
                f'operator=test contract=2 id={binding["attempt"]} state_sha256={digest(failed)} '
                f'artifact_sha256={"f"*64} after=12,12 at=2026-12-06T00:00:00Z\n').encode()
        state=(f'PARTIAL_RECONCILED mode=current-slot date=2026-12-05 artifact={artifact} '
               f'failed_sha256={digest(failed)} artifact_sha256={"f"*64} receipt_sha256={digest(native)} '
               'before=10,10 after=12,12 slot=04\n').encode()
        proof=(f'sha256={digest(state)} failed_sha256={digest(failed)} artifact_sha256={"f"*64} '
               f'receipt_sha256={digest(native)}\n').encode()
        return FakeRecord({'state':state,'failed-state':failed,
                           'reconciliation.receipt':native,'reconciliation-proof':proof}), \
               FakeRecord({'coordination-started-state':started})

    def test_exact_proof_closes_original_unknown_not_new_attempt(self):
        tick,claim,binding=self.running()
        # The fixture binds the ledger before evidence creation; freeze the same
        # synthetic started hash into its stored immutable binding for this test.
        record,sidecar=self.evidence(binding)
        from policy import canonical
        self.queue.db.execute('UPDATE tickets SET binding=? WHERE id=?',(canonical(binding),tick.identity))
        self.queue.cancel(tick.identity,support.NOW+5)
        telegram=self.tick('hiaimediaen',invocation='3'*32,deadline=support.NOW+3600)
        tg_owner=dict(support.OWNER,unit='social-monitor-telegram-channel.service',invocation='b'*32)
        self.assertIsNone(self.queue.claim(tg_owner,'hiaimediaen',support.NOW+6,
                                          support.NATIVE,1,'b'*64))
        with patch.object(coordinator.os.path,'lexists',return_value=False), \
             patch.object(coordinator,'artifact_digest',return_value='f'*64):
            receipt=coordinator.terminal_receipt(record,sidecar,binding,support.NOW+1000)
            self.assertEqual(self.queue.reconcile_terminal(tick.identity,receipt,support.NOW+1000,
                             lambda owner:owner==support.OWNER,lambda:True,lambda *_:True),'PARTIAL')
        row=self.queue.get(tick.identity)
        self.assertEqual((row['state'],row['attempt'],row['claim']),('PARTIAL',binding['attempt'],claim['claim']))
        claimed=self.queue.claim(tg_owner,'hiaimediaen',support.NOW+1001,support.NATIVE,1,'b'*64)
        self.assertEqual(claimed['id'],telegram.identity)
        self.assertEqual(self.queue.db.execute('SELECT count(*) FROM tickets').fetchone()[0],2)

    def test_pending_reconciliation_or_future_failed_state_refuses(self):
        _,_,binding=self.running();record,sidecar=self.evidence(binding)
        with patch.object(coordinator.os.path,'lexists',return_value=True), \
             self.assertRaisesRegex(Refusal,'main-reconciled-pending'):
            coordinator.terminal_receipt(record,sidecar,binding,support.NOW+10)
        with patch.object(coordinator.os.path,'lexists',return_value=False), \
             self.assertRaisesRegex(Refusal,'main-reconciled-time-future'):
            coordinator.terminal_receipt(record,sidecar,binding,support.NOW+3)
