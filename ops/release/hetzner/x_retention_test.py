"""X retention rotates synthetic state without contacting a Docker daemon."""
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from contract import Denied, atomic, digest, read_json
from x_controller import historical_admission, transaction_closed
from x_retention import finish_retention, ledger, retain_images, tag


def image(value):
    return 'sha256:' + value * 64


class Docker:
    def __init__(self, root):
        self.root, self.tags, self.used, self.calls = root, {}, set(), []
        self.fail_tag_after_effect = False
        self.fail_remove_after_effect = False
        self.absent_images = set()

    def docker(self, *args):
        self.calls.append(args)
        if args[:2] == ('image', 'ls'):
            return self.tags.get(args[4].removeprefix('reference='), '').encode()
        if args[:2] == ('image', 'tag'):
            source, target = args[2:]
            if source in self.absent_images:
                raise AssertionError('candidate image was never imported')
            if source not in ledger(self.root):
                raise AssertionError('tag ownership was not durable before mutation')
            self.tags[target] = source
            if self.fail_tag_after_effect:
                self.fail_tag_after_effect = False
                raise Denied('host-image-tag-failed')
            return b''
        if args[:2] == ('ps', '-aq'):
            return b'synthetic-container' if args[-1].removeprefix('ancestor=') in self.used else b''
        if args[:2] == ('image', 'rm'):
            if len(args) != 3 or not args[2].startswith('smrel-x-keep-'):
                raise AssertionError('foreign or broad image removal')
            self.tags.pop(args[2])
            if self.fail_remove_after_effect:
                self.fail_remove_after_effect = False
                raise Denied('host-image-remove-failed')
            return b''
        raise AssertionError('unmodeled Docker operation')


class XRetention(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        for name in ('admissions', 'transactions', 'receipts', 'inbox', 'release-reconciliations'):
            (self.root / name).mkdir()
        self.host = Docker(self.root)
        self.core = SimpleNamespace(host=self.host)

    def release(self, number, candidate, previous, *, finished=True, retain=True):
        admission = {'sha': f'{number:040x}', 'ci_run_id': str(number), 'ci_run_attempt': '2',
                     'image_id': image(candidate), 'previous_image_id': image(previous),
                     'previous_container_id': 'd' * 64,
                     'archive_sha256': image('e'), 'runtime_sha256': image('e'), 'snapshot_sha256': image('e'),
                     'database': {'relative': 'state.db', 'device': 1, 'inode': 42}}
        key = admission['sha'] + '-' + admission['ci_run_id']
        atomic(self.root / 'admissions' / (key + '.json'), admission, immutable=True)
        tx = {'admission': admission, 'phase': 'finished' if finished else 'prepared',
              'outcome': 'activated' if finished else None, 'direction': 'activate',
              'created_id': 'f' * 64, 'started_at_ns': number}
        atomic(self.root / 'transactions' / (key + '.json'), tx)
        if finished:
            receipt = {**admission, 'schema': 'social-monitor-x-release-receipt-v1',
                       'admission_sha256': digest(admission), 'scope': ['social-x-collector'],
                       'container_id': tx['created_id'], 'active_image_id': admission['image_id'],
                       'outcome': 'activated', 'started_at_ns': number}
            atomic(self.root / 'receipts' / (key + '.json'), receipt, immutable=True)
        for suffix in ('.zip', '.tar'):
            (self.root / 'inbox' / (key + '-2' + suffix)).write_bytes(b'synthetic archive')
        if retain:
            retain_images(self.core, self.root, admission)
        return key, admission

    def preserved_rollback(self, release, *, original=True):
        key, admission = release
        container = admission['previous_container_id'] if original else 'c' * 64
        path = self.root / 'transactions' / (key + '.json')
        tx = read_json(path)
        tx.update(direction='rollback', phase='finished', outcome='rolled-back',
                  origin_id=container, created_id=container)
        atomic(path, tx)
        receipt = {**admission, 'schema': 'social-monitor-x-release-receipt-v1',
                   'admission_sha256': digest(admission), 'scope': ['social-x-collector'],
                   'container_id': container, 'active_image_id': admission['previous_image_id'],
                   'outcome': 'rolled-back', 'started_at_ns': tx['started_at_ns']}
        atomic(self.root / 'receipts' / (key + '-rollback.json'), receipt, immutable=True)

    def abandoned_preparation(self, release):
        """Synthetic root disposition; controller/host qualification is tested separately."""
        key, admission = release
        tx_path = self.root / 'transactions' / (key + '.json')
        tx = read_json(tx_path)
        tx.pop('created_id')
        tx.update(origin_id=admission['previous_container_id'],
                  origin_started_at='2026-01-01T00:00:01Z', origin_restart_count=0)
        atomic(tx_path, tx)
        disposition = {'schema': 'social-monitor-x-preparation-reconciliation-v1',
                       'disposition': 'abandoned-preparation', 'key': key,
                       'admission_sha256': digest(admission), 'journal_sha256': digest(tx),
                       'container_id': tx['origin_id'], 'image_id': admission['previous_image_id'],
                       'origin_started_at': tx['origin_started_at'], 'origin_restart_count': 0,
                       'snapshot_sha256': admission['snapshot_sha256'], 'observed_at_ns': 123456789}
        path = self.root / 'release-reconciliations' / (key + '.json')
        atomic(path, disposition, immutable=True)
        self.assertTrue(transaction_closed(tx_path))
        return path

    def finish(self, release):
        finish_retention(self.core, self.root, *release,
                         historical_admission=historical_admission, transaction_closed=transaction_closed)

    def payloads(self, release):
        return [self.root / 'inbox' / (release[0] + '-2' + suffix) for suffix in ('.zip', '.tar')]

    def test_rotation_retains_current_pair_and_leaves_foreign_tags_and_history(self):
        first = self.release(1, 'a', 'b')
        self.finish(first)
        current = self.release(2, 'c', 'a')
        self.host.tags['smrel-keep-' + 'b' * 64] = image('b')
        self.host.tags[tag(image('d'))] = image('d')  # Not in our ownership ledger.
        self.finish(current)
        self.assertEqual(ledger(self.root), {image('a'), image('c')})
        self.assertNotIn(tag(image('b')), self.host.tags)
        self.assertEqual(self.host.tags['smrel-keep-' + 'b' * 64], image('b'))
        self.assertIn(tag(image('d')), self.host.tags)
        self.assertTrue(all(not p.exists() for r in (first, current) for p in self.payloads(r)))
        for release in (first, current):
            for family in ('admissions', 'transactions', 'receipts'):
                self.assertTrue((self.root / family / (release[0] + '.json')).is_file())

    def test_unfinished_transaction_images_and_payloads_remain(self):
        self.release(1, 'a', 'b')
        current = self.release(2, 'c', 'a')
        unfinished = self.release(3, 'd', 'b', finished=False)
        self.finish(current)
        self.assertEqual(ledger(self.root), {image(v) for v in 'abcd'})
        self.assertTrue(all(p.exists() for p in self.payloads(unfinished)))
        self.assertTrue(all(not p.exists() for p in self.payloads(current)))

    def test_unfinished_unimported_candidate_is_neither_tagged_nor_required(self):
        current = self.release(1, 'a', 'b')
        unfinished = self.release(2, 'c', 'a', finished=False, retain=False)
        self.host.absent_images.add(image('c'))
        self.finish(current)
        self.assertEqual(ledger(self.root), {image('a'), image('b')})
        self.assertTrue(all(p.exists() for p in self.payloads(unfinished)))

    def test_abandoned_preparation_never_replaces_newest_successful_rollback_pair(self):
        previous = self.release(1, 'a', 'b')
        abandoned = self.release(2, 'c', 'a', finished=False)
        self.abandoned_preparation(abandoned)
        self.finish(abandoned)
        self.assertEqual(ledger(self.root), {image('a'), image('b')})
        self.assertNotIn(tag(image('c')), self.host.tags)
        self.assertTrue(all(not p.exists() for r in (previous, abandoned) for p in self.payloads(r)))
        self.finish(previous)
        self.assertEqual(ledger(self.root), {image('a'), image('b')})

    def test_abandoned_candidate_stays_retained_while_any_container_references_it(self):
        abandoned = self.release(1, 'a', 'b', finished=False)
        self.abandoned_preparation(abandoned)
        self.host.used.add(image('a'))
        self.finish(abandoned)
        self.assertEqual(ledger(self.root), {image('a'), image('b')})
        self.assertIn(tag(image('a')), self.host.tags)
        self.host.used.clear()
        self.finish(abandoned)
        self.assertEqual(ledger(self.root), {image('b')})
        self.assertNotIn(tag(image('a')), self.host.tags)

    def test_invalid_preparation_disposition_cannot_authorize_retirement(self):
        current = self.release(1, 'a', 'b')
        abandoned = self.release(2, 'c', 'a', finished=False)
        disposition = self.abandoned_preparation(abandoned)
        record = read_json(disposition)
        atomic(disposition, {**record, 'journal_sha256': image('f')})
        with self.assertRaisesRegex(Denied, 'x-retention-journal'):
            self.finish(abandoned)
        self.assertTrue(all(p.exists() for p in self.payloads(abandoned)))
        self.finish(current)
        self.assertEqual(ledger(self.root), {image('a'), image('b'), image('c')})
        self.assertTrue(all(p.exists() for p in self.payloads(abandoned)))

    def test_pre_cutover_rollback_retains_only_original_without_importing_candidate(self):
        current = self.release(1, 'a', 'b', finished=False, retain=False)
        self.preserved_rollback(current)
        self.host.absent_images.add(image('a'))
        self.finish(current)
        self.assertEqual(ledger(self.root), {image('b')})
        self.assertEqual(self.host.tags, {tag(image('b')): image('b')})
        self.assertTrue(all(not p.exists() for p in self.payloads(current)))
        self.finish(current)
        self.assertEqual(ledger(self.root), {image('b')})

    def test_pre_cutover_rollback_preserves_candidate_if_previously_owned(self):
        current = self.release(1, 'a', 'b', finished=False)
        self.preserved_rollback(current)
        self.finish(current)
        self.assertEqual(ledger(self.root), {image('a'), image('b')})
        self.assertEqual(set(self.host.tags.values()), {image('a'), image('b')})

    def test_original_rollback_tag_crash_reconciles_without_candidate(self):
        current = self.release(1, 'a', 'b', finished=False, retain=False)
        self.preserved_rollback(current)
        self.host.absent_images.add(image('a'))
        self.host.fail_tag_after_effect = True
        with self.assertRaisesRegex(Denied, 'host-image-tag-failed'):
            self.finish(current)
        self.assertEqual(ledger(self.root), {image('b')})
        self.assertTrue(all(p.exists() for p in self.payloads(current)))
        self.finish(current)
        self.assertEqual(self.host.tags, {tag(image('b')): image('b')})

    def test_original_rollback_replay_finishes_interrupted_obsolete_cleanup(self):
        previous = self.release(1, 'a', 'b')
        current = self.release(2, 'c', 'a', finished=False, retain=False)
        self.preserved_rollback(current)
        self.host.absent_images.add(image('c'))
        self.host.fail_remove_after_effect = True
        with self.assertRaisesRegex(Denied, 'host-image-remove-failed'):
            self.finish(current)
        self.assertEqual(ledger(self.root), {image('a'), image('b')})
        self.finish(current)
        self.assertEqual(ledger(self.root), {image('a')})
        self.assertTrue(all(not p.exists() for r in (previous, current) for p in self.payloads(r)))

    def test_other_terminal_outcomes_still_require_both_owned_images(self):
        for rollback in (False, True):
            with self.subTest(rollback=rollback):
                current = self.release(2 if rollback else 1, 'a', 'b', finished=not rollback, retain=False)
                if rollback:
                    self.preserved_rollback(current, original=False)
                before = len(self.host.calls)
                with self.assertRaisesRegex(Denied, 'x-retention-ledger'):
                    self.finish(current)
                self.assertEqual(len(self.host.calls), before)
                self.assertTrue(all(p.exists() for p in self.payloads(current)))
                self.assertFalse((self.root / 'retention.json').exists())

    def test_container_reference_preserves_stale_tag_until_a_later_cleanup(self):
        self.release(1, 'a', 'b')
        current = self.release(2, 'c', 'a')
        self.host.used.add(image('b'))
        self.finish(current)
        self.assertIn(image('b'), ledger(self.root))
        self.assertIn(tag(image('b')), self.host.tags)
        self.host.used.clear()
        self.finish(current)
        self.assertNotIn(image('b'), ledger(self.root))
        self.assertNotIn(tag(image('b')), self.host.tags)

    def test_repeating_older_completion_does_not_retire_newest_rollback_pair(self):
        previous = self.release(1, 'a', 'b')
        current = self.release(2, 'c', 'a')
        self.finish(current)
        retain_images(self.core, self.root, previous[1])
        self.finish(previous)
        self.assertTrue({image('a'), image('c')} <= ledger(self.root))
        self.assertIn(tag(image('c')), self.host.tags)

    def test_tag_creation_crash_has_durable_ownership_and_reconciles(self):
        admission = {'sha': 'a' * 40, 'ci_run_id': '1', 'ci_run_attempt': '2',
                     'image_id': image('a'), 'previous_image_id': image('b')}
        self.host.fail_tag_after_effect = True
        with self.assertRaisesRegex(Denied, 'host-image-tag-failed'):
            retain_images(self.core, self.root, admission)
        self.assertEqual(ledger(self.root), {image('a'), image('b')})
        retain_images(self.core, self.root, admission)
        self.assertEqual({self.host.tags[tag(image(v))] for v in 'ab'}, {image('a'), image('b')})

    def test_tag_conflicts_stop_retention_without_overwriting_or_removing_foreign_image(self):
        self.release(1, 'a', 'b')
        current = self.release(2, 'c', 'a')
        for value in ('b', 'a'):
            with self.subTest(tag=value):
                self.host.tags[tag(image(value))] = image('f')
                before = len(self.host.calls)
                with self.assertRaisesRegex(Denied, 'retention-tag-conflict'):
                    self.finish(current)
                self.assertFalse(any(call[:2] == ('image', 'rm') for call in self.host.calls[before:]))
                self.assertTrue(all(p.exists() for p in self.payloads(current)))
                self.assertEqual(self.host.tags[tag(image(value))], image('f'))
                self.host.tags[tag(image(value))] = image(value)

    def test_missing_tag_reconciles_interrupted_cleanup_and_repairs_needed_tag(self):
        self.release(1, 'a', 'b')
        current = self.release(2, 'c', 'a')
        del self.host.tags[tag(image('b'))]
        del self.host.tags[tag(image('a'))]
        self.finish(current)
        self.assertEqual(ledger(self.root), {image('a'), image('c')})
        self.assertEqual(self.host.tags[tag(image('a'))], image('a'))

    def test_malformed_terminal_receipt_never_retires_payloads_or_images(self):
        previous = self.release(1, 'a', 'b')
        current = self.release(2, 'c', 'a')
        path = self.root / 'receipts' / (previous[0] + '.json')
        receipt = read_json(path); receipt.pop('database'); atomic(path, receipt)
        with self.assertRaisesRegex(Denied, 'x-retention-journal'):
            self.finish(current)
        self.assertTrue(all(p.exists() for r in (previous, current) for p in self.payloads(r)))
        self.assertIn(tag(image('b')), self.host.tags)

    def test_payload_alias_is_refused_without_touching_target(self):
        current = self.release(1, 'a', 'b')
        archive = self.payloads(current)[0]
        archive.unlink()
        outside = self.root / 'unrelated'; outside.write_bytes(b'keep')
        archive.symlink_to(outside)
        with self.assertRaisesRegex(Denied, 'x-retention-payload'):
            self.finish(current)
        self.assertEqual(outside.read_bytes(), b'keep')
        self.assertTrue(archive.is_symlink())

    def test_malformed_ledger_denies_before_tagging(self):
        current = self.release(1, 'a', 'b')
        atomic(self.root / 'retention.json', {'version': 1, 'images': ['invalid']})
        before = len(self.host.calls)
        with self.assertRaisesRegex(Denied, 'x-retention-ledger'):
            retain_images(self.core, self.root, current[1])
        self.assertEqual(len(self.host.calls), before)


if __name__ == '__main__':
    unittest.main()
