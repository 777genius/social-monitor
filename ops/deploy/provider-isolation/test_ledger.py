"""Synthetic source scopes and fake native guard; never runs real providers."""
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
from dataclasses import replace
import multiprocessing
import os
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch
import uuid

from ledger import Authority, Refused, Scope, SourceAttemptLedger

HERE = Path(__file__).resolve().parent
TENANT = '10000000-0000-4000-8000-000000000001'
WORKSPACE = '10000000-0000-4000-8000-000000000002'
BINDING_A = '10000000-0000-4000-8000-000000000003'
BINDING_B = '10000000-0000-4000-8000-000000000004'
WINDOW = 1798372800


def uid(): return str(uuid.uuid4())


class Guard:
    def __init__(self, candidate=True, pair=True, terminal=True):
        self.allow_candidate, self.allow_pair, self.allow_terminal = candidate, pair, terminal
        self.candidates = self.pairs = self.terminals = 0

    def candidate(self, attempt_id, scope, authority):
        self.candidates += 1
        return self.allow_candidate

    def pair(self, old_id, old_scope, old_authority, new_id, new_scope, new_authority):
        self.pairs += 1
        return self.allow_pair

    def terminal(self, attempt_id, scope, authority, outcome, evidence):
        self.terminals += 1
        return self.allow_terminal


def process_claim(data):
    root, scope, authority = data
    try:
        ledger = SourceAttemptLedger(root, owner_uid=os.geteuid())
    except Refused:
        return 'refused'
    try:
        try:
            ledger.create_intent(uid(), scope, authority, Guard())
            return 'created'
        except Refused:
            return 'refused'
    finally:
        ledger.close()


def process_open_existing(root, sender):
    try:
        ledger = SourceAttemptLedger(root, owner_uid=os.geteuid())
    except Refused:
        sender.send('refused')
    else:
        ledger.close()
        sender.send('accepted')
    finally:
        sender.close()


class IsolationLedgerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='TEST-provider-ledger-', dir=HERE)
        self.root = Path(self.tmp.name)
        self.ledger = SourceAttemptLedger(self.root, owner_uid=os.geteuid())
        self.a = Scope(TENANT, WORKSPACE, BINDING_A, 'x-twitter', WINDOW, WINDOW + 14400)
        self.b = Scope(TENANT, WORKSPACE, BINDING_B, 'rss', WINDOW, WINDOW + 14400)
        self.auth_a = Authority(111, 'provider-x.service', uid())
        self.auth_b = Authority(222, 'provider-rss.service', uid())
        self.guard = Guard()

    def tearDown(self):
        self.ledger.close()
        self.tmp.cleanup()

    def unknown_a(self):
        ident = uid()
        self.ledger.create_intent(ident, self.a, self.auth_a, self.guard)
        self.ledger.mark_running(ident, self.guard)
        self.ledger.mark_unknown(ident)
        return ident

    def test_unknown_source_does_not_block_an_independently_fenced_source(self):
        ident = self.unknown_a()
        other = self.ledger.create_intent(uid(), self.b, self.auth_b, self.guard)
        self.assertEqual(other['state'], 'INTENT')
        self.assertEqual(self.ledger.get(ident)['state'], 'UNKNOWN')
        self.assertEqual(self.guard.pairs, 2)

    def test_other_source_can_finish_and_run_next_window_while_first_is_unknown(self):
        first = self.unknown_a()
        second = uid()
        self.ledger.create_intent(second, self.b, self.auth_b, self.guard)
        self.ledger.mark_running(second, self.guard)
        self.ledger.finish(second, 'COMPLETED', 'a'*64, self.guard)
        next_window = replace(self.b, window_start=WINDOW+14400, window_end=WINDOW+28800)
        next_authority = replace(self.auth_b, generation=uid())
        third = uid()
        self.ledger.create_intent(third, next_window, next_authority, self.guard)
        self.assertEqual(self.ledger.mark_running(third, self.guard)['state'], 'RUNNING')
        self.assertEqual(self.ledger.get(first)['state'], 'UNKNOWN')
        self.assertEqual(self.ledger.get(second)['state'], 'COMPLETED')

    def test_unknown_blocks_same_source_in_later_window_without_effect_replay(self):
        ident = self.unknown_a()
        later = replace(self.a, window_start=WINDOW+14400, window_end=WINDOW+28800)
        with self.assertRaisesRegex(Refused, 'source-has-unresolved-attempt'):
            self.ledger.create_intent(uid(), later, self.auth_a, self.guard)
        self.assertEqual(self.ledger.get(ident)['state'], 'UNKNOWN')

    def test_shared_role_cgroup_or_generation_always_blocks_other_source(self):
        self.unknown_a()
        for candidate in (replace(self.auth_b, role_oid=self.auth_a.role_oid),
                          replace(self.auth_b, cgroup=self.auth_a.cgroup),
                          replace(self.auth_b, generation=self.auth_a.generation)):
            with self.subTest(candidate=candidate), self.assertRaisesRegex(Refused, 'shared-authority'):
                self.ledger.create_intent(uid(), self.b, candidate, self.guard)

    def test_no_verified_confinement_or_pair_proof_means_no_intent(self):
        self.unknown_a()
        for guard, reason in ((Guard(candidate=False), 'candidate-not-confined'),
                              (Guard(pair=False), 'independent-authority-unproven')):
            with self.subTest(reason=reason), self.assertRaisesRegex(Refused, reason):
                self.ledger.create_intent(uid(), self.b, self.auth_b, guard)
        self.assertEqual(self.ledger.db.execute('SELECT count(*) FROM attempts').fetchone()[0], 1)

    def test_late_or_forged_terminal_never_clears_unknown(self):
        ident = self.unknown_a()
        with self.assertRaisesRegex(Refused, 'terminal-unproven'):
            self.ledger.finish(ident, 'PARTIAL', 'f'*64, Guard(terminal=False))
        self.assertEqual(self.ledger.get(ident)['state'], 'UNKNOWN')
        result = self.ledger.finish(ident, 'PARTIAL', 'f'*64, self.guard)
        self.assertEqual((result['state'], result['terminal_evidence']), ('PARTIAL', 'f'*64))
        self.assertEqual(self.guard.terminals, 2)

    def test_completed_window_cannot_be_replayed_or_overlapped(self):
        ident = self.unknown_a()
        self.ledger.finish(ident, 'PARTIAL', 'f'*64, self.guard)
        for scope in (self.a, replace(self.a, window_start=WINDOW+1, window_end=WINDOW+14401)):
            with self.subTest(scope=scope), self.assertRaisesRegex(Refused, 'source-window-already-attempted'):
                self.ledger.create_intent(uid(), scope, self.auth_a, self.guard)
        later = replace(self.a, window_start=WINDOW+14400, window_end=WINDOW+28800)
        self.assertEqual(self.ledger.create_intent(uid(), later, self.auth_a, self.guard)['state'], 'INTENT')

    def test_unknown_survives_reopen_and_expiry_does_not_create_retry(self):
        ident = self.unknown_a()
        self.ledger.close()
        self.ledger = SourceAttemptLedger(self.root, owner_uid=os.geteuid())
        self.assertEqual(self.ledger.get(ident)['state'], 'UNKNOWN')
        later = replace(self.a, window_start=WINDOW+14400, window_end=WINDOW+28800)
        with self.assertRaises(Refused):
            self.ledger.create_intent(uid(), later, self.auth_a, self.guard)

    def test_existing_truncated_ledger_fails_closed_instead_of_losing_unknown(self):
        self.unknown_a()
        self.ledger.close()
        with open(self.root / 'source-attempts.sqlite', 'wb'):
            pass
        with self.assertRaisesRegex(Refused, 'ledger-existing-uninitialized'):
            SourceAttemptLedger(self.root, owner_uid=os.geteuid())

    def test_missing_database_does_not_reinitialize_existing_anchor(self):
        self.unknown_a()
        self.ledger.close()
        self.ledger.path.unlink()
        with self.assertRaisesRegex(Refused, 'ledger-database-missing'):
            SourceAttemptLedger(self.root, owner_uid=os.geteuid())
        self.assertFalse(self.ledger.path.exists())

    def test_missing_anchor_fails_while_open_and_on_reopen(self):
        ident = self.unknown_a()
        self.ledger.anchor.unlink()
        with self.assertRaisesRegex(Refused, 'ledger-anchor-custody'):
            self.ledger.mark_unknown(ident)
        self.ledger.close()
        with self.assertRaisesRegex(Refused, 'ledger-anchor-missing'):
            SourceAttemptLedger(self.root, owner_uid=os.geteuid())

    def test_mismatched_anchor_does_not_accept_a_different_ledger(self):
        other_root = self.root / 'other-ledger'
        other_root.mkdir(mode=0o700)
        other = SourceAttemptLedger(other_root, owner_uid=os.geteuid())
        try:
            self.ledger.anchor.write_bytes(other.anchor.read_bytes())
            with self.assertRaisesRegex(Refused, 'ledger-anchor-replaced'):
                self.ledger.get(uid())
            self.ledger.close()
            with self.assertRaisesRegex(Refused, 'ledger-identity-mismatch'):
                SourceAttemptLedger(self.root, owner_uid=os.geteuid())
        finally:
            other.close()

    def test_failed_anchor_fsync_does_not_allow_silent_reinitialization(self):
        root = self.root / 'failed-anchor'
        root.mkdir(mode=0o700)
        with patch('ledger.os.fsync', side_effect=OSError('synthetic fsync failure')):
            with self.assertRaisesRegex(OSError, 'synthetic fsync failure'):
                SourceAttemptLedger(root, owner_uid=os.geteuid())
        with self.assertRaisesRegex(Refused, 'ledger-database-missing'):
            SourceAttemptLedger(root, owner_uid=os.geteuid())

    def test_failed_anchor_directory_fsync_does_not_initialize_database(self):
        root = self.root / 'failed-anchor-directory'
        root.mkdir(mode=0o700)
        with patch('ledger.os.fsync', side_effect=[None, OSError('synthetic directory fsync failure')]):
            with self.assertRaisesRegex(OSError, 'synthetic directory fsync failure'):
                SourceAttemptLedger(root, owner_uid=os.geteuid())
        with self.assertRaisesRegex(Refused, 'ledger-database-missing'):
            SourceAttemptLedger(root, owner_uid=os.geteuid())

    def test_fifo_anchor_is_rejected_without_blocking(self):
        self.ledger.close()
        self.ledger.anchor.unlink()
        os.mkfifo(self.ledger.anchor, 0o600)
        context = multiprocessing.get_context('spawn')
        receiver, sender = context.Pipe(duplex=False)
        process = context.Process(target=process_open_existing, args=(self.root, sender))
        process.start()
        sender.close()
        try:
            self.assertTrue(receiver.poll(5), 'opening synthetic FIFO anchor blocked')
            self.assertEqual(receiver.recv(), 'refused')
            process.join(timeout=5)
            self.assertEqual(process.exitcode, 0)
        finally:
            receiver.close()
            if process.is_alive():
                process.terminate()
                process.join(timeout=5)

    def test_invalid_database_identity_fails_closed(self):
        self.ledger.db.execute('DROP TABLE ledger_identity')
        with self.assertRaisesRegex(Refused, 'ledger-identity-invalid'):
            self.ledger.get(uid())

    def test_partial_anchor_and_unsupported_version_fail_closed(self):
        self.ledger.anchor.write_bytes(b'incomplete')
        self.ledger.close()
        with self.assertRaisesRegex(Refused, 'ledger-anchor-custody'):
            SourceAttemptLedger(self.root, owner_uid=os.geteuid())
        other_root = self.root / 'old-version'
        other_root.mkdir(mode=0o700)
        other = SourceAttemptLedger(other_root, owner_uid=os.geteuid())
        other.db.execute('PRAGMA user_version=1')
        other.close()
        with self.assertRaisesRegex(Refused, 'ledger-version'):
            SourceAttemptLedger(other_root, owner_uid=os.geteuid())

    def test_concurrent_open_rejects_ledger_before_first_initialization_commits(self):
        root = self.root / 'first-open'
        root.mkdir(mode=0o700)
        created = threading.Event()
        resume = threading.Event()
        real_open = os.open

        def pause_creator(path, flags, *args):
            fd = real_open(path, flags, *args)
            if str(path) == str(root / 'source-attempts.sqlite') and flags & os.O_EXCL:
                created.set()
                if not resume.wait(30):
                    os.close(fd)
                    raise RuntimeError('synthetic first-open barrier timed out')
            return fd

        def initialize():
            ledger = SourceAttemptLedger(root, owner_uid=os.geteuid())
            try:
                return ledger.all_validated()
            finally:
                ledger.close()

        with patch('ledger.os.open', side_effect=pause_creator), ThreadPoolExecutor(max_workers=1) as pool:
            first = pool.submit(initialize)
            try:
                self.assertTrue(created.wait(10))
                with self.assertRaisesRegex(Refused, 'ledger-existing-uninitialized'):
                    SourceAttemptLedger(root, owner_uid=os.geteuid())
            finally:
                resume.set()
            self.assertEqual(first.result(timeout=10), [])

    def test_same_scope_race_has_one_durable_intent(self):
        def claim(_):
            ledger = SourceAttemptLedger(self.root, owner_uid=os.geteuid())
            try:
                try:
                    ledger.create_intent(uid(), self.a, self.auth_a, Guard())
                    return 'created'
                except Refused:
                    return 'refused'
            finally:
                ledger.close()
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(claim, range(2)))
        self.assertCountEqual(results, ['created', 'refused'])
        self.assertEqual(self.ledger.db.execute('SELECT count(*) FROM attempts').fetchone()[0], 1)

    def test_changed_pair_proof_refuses_before_running(self):
        self.unknown_a()
        ident = uid()
        self.ledger.create_intent(ident, self.b, self.auth_b, self.guard)
        with self.assertRaisesRegex(Refused, 'independent-authority-unproven'):
            self.ledger.mark_running(ident, Guard(pair=False))
        self.assertEqual(self.ledger.get(ident)['state'], 'INTENT')

    def test_changed_pair_during_intent_rolls_back(self):
        self.unknown_a()
        class ChangingGuard(Guard):
            def pair(self, *args):
                self.pairs += 1
                return self.pairs == 1
        with self.assertRaisesRegex(Refused, 'independent-authority-unproven'):
            self.ledger.create_intent(uid(), self.b, self.auth_b, ChangingGuard())
        self.assertEqual(self.ledger.db.execute('SELECT count(*) FROM attempts').fetchone()[0], 1)

    def test_crash_after_intent_cannot_replay_that_scope_but_other_scope_can_run(self):
        ident = uid()
        self.ledger.create_intent(ident, self.a, self.auth_a, self.guard)
        self.ledger.close()
        self.ledger = SourceAttemptLedger(self.root, owner_uid=os.geteuid())
        self.ledger.mark_unknown(ident)
        with self.assertRaisesRegex(Refused, 'source-window-already-attempted'):
            self.ledger.create_intent(uid(), self.a, self.auth_a, self.guard)
        other = uid()
        self.ledger.create_intent(other, self.b, self.auth_b, self.guard)
        self.assertEqual(self.ledger.mark_running(other, self.guard)['state'], 'RUNNING')
        self.assertEqual(self.ledger.get(ident)['state'], 'UNKNOWN')

    def test_two_real_processes_cannot_claim_one_source_window(self):
        with ProcessPoolExecutor(max_workers=2, mp_context=multiprocessing.get_context('spawn')) as pool:
            results = list(pool.map(process_claim, ((self.root, self.a, self.auth_a),
                                                    (self.root, self.a, self.auth_a))))
        self.assertCountEqual(results, ['created', 'refused'])
        self.assertEqual(self.ledger.db.execute('SELECT count(*) FROM attempts').fetchone()[0], 1)

    def test_two_processes_cannot_initialize_and_claim_the_same_fresh_ledger(self):
        root = self.root / 'fresh-race'
        root.mkdir(mode=0o700)
        with ProcessPoolExecutor(max_workers=2, mp_context=multiprocessing.get_context('spawn')) as pool:
            results = list(pool.map(process_claim, ((root, self.a, self.auth_a), (root, self.a, self.auth_a))))
        self.assertCountEqual(results, ['created', 'refused'])
        ledger = SourceAttemptLedger(root, owner_uid=os.geteuid())
        try:
            self.assertEqual(len(ledger.all_validated()), 1)
        finally:
            ledger.close()

    def test_shared_authority_race_has_only_one_intent(self):
        def claim(data):
            scope, auth = data
            ledger = SourceAttemptLedger(self.root, owner_uid=os.geteuid())
            try:
                try:
                    ledger.create_intent(uid(), scope, auth, Guard())
                    return 'created'
                except Refused:
                    return 'refused'
            finally:
                ledger.close()
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(claim, ((self.a, self.auth_a),
                                            (self.b, replace(self.auth_b, role_oid=self.auth_a.role_oid)))))
        self.assertCountEqual(results, ['created', 'refused'])
        self.assertEqual(self.ledger.db.execute('SELECT count(*) FROM attempts').fetchone()[0], 1)

    def test_replaced_ledger_is_not_silently_accepted(self):
        self.ledger.path.rename(self.root/'old.sqlite')
        self.ledger.path.write_bytes(b'replacement')
        self.ledger.path.chmod(0o600)
        with self.assertRaisesRegex(Refused, 'ledger-file-replaced'):
            self.ledger.create_intent(uid(), self.a, self.auth_a, self.guard)

    def test_corrupt_existing_rows_cannot_disappear_from_admission_checks(self):
        ident = self.unknown_a()
        original = dict(self.ledger.db.execute('SELECT * FROM attempts WHERE id=?', (ident,)).fetchone())
        corruptions = (
            ('state', 'MISSING'),
            ('scope', '{}'),
            ('binding', BINDING_B),
            ('authority', '{}'),
            ('terminal_evidence', 'f' * 64),
        )
        for column, value in corruptions:
            with self.subTest(column=column):
                self.ledger.db.execute(f'UPDATE attempts SET {column}=? WHERE id=?', (value, ident))
                with self.assertRaisesRegex(Refused, 'ledger-row-corrupt'):
                    self.ledger.create_intent(uid(), self.b, self.auth_b, self.guard)
                self.ledger.db.execute(f'UPDATE attempts SET {column}=? WHERE id=?', (original[column], ident))

    def test_symlinked_ledger_is_refused(self):
        self.ledger.close()
        self.ledger.path.rename(self.root/'actual.sqlite')
        self.ledger.path.symlink_to(self.root/'actual.sqlite')
        with self.assertRaisesRegex(Refused, 'ledger-file-custody'):
            SourceAttemptLedger(self.root, owner_uid=os.geteuid())
        self.ledger.path.unlink()
        (self.root/'actual.sqlite').rename(self.ledger.path)
        self.ledger = SourceAttemptLedger(self.root, owner_uid=os.geteuid())


if __name__ == '__main__':
    unittest.main()
