import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from admission import Refusal
from install import MACHINE_ID, digest, write_files, write_fd
import route_reload as flow

class RouteReloadTests(unittest.TestCase):
    def exercise(self, mode):
        with tempfile.TemporaryDirectory(prefix='TEST-hn-route-only-') as directory:
            root = Path(directory);source = root / 'config';source.write_bytes(b'original policy')
            source.chmod(0o600);lock = root / 'lock';lock.write_bytes(b'');lock.chmod(0o600)
            output = root / 'result';reloads = [];identity_reads = [];parent_syncs = []
            real_fsync = os.fsync
            def syncing(fd):
                info, parent = os.fstat(fd), root.stat()
                if (info.st_dev, info.st_ino) == (parent.st_dev, parent.st_ino):
                    self.assertTrue(output.is_dir())
                    self.assertEqual(source.read_bytes(), b'original policy')
                    parent_syncs.append('synced')
                real_fsync(fd)
            def pin(path):
                p = lock if str(path) == flow.LOCK else Path(path);s = p.lstat()
                return {'path': str(p), 'identity': [s.st_dev, s.st_ino], 'mode': s.st_mode & 0o777,
                  'sha256': digest(p.read_bytes())}, p.read_bytes()
            spec, original = pin(source)
            def opened(value):return os.open(value['path'], os.O_RDWR), Path(value['path']).read_bytes()
            def recheck(specs, fds, contents):
                for name, fd in fds.items():
                    info = Path(specs[name]['path']).lstat();held = os.fstat(fd)
                    if [info.st_dev, info.st_ino] != specs[name]['identity'] or info.st_ino != held.st_ino:
                        raise Refusal('managed-name-changed')
                    os.lseek(fd, 0, os.SEEK_SET)
                    if os.read(fd, 10000) != contents[name]:raise Refusal('file-content-changed')
            class Component:
                NAME = 'synthetic-hn'
                @staticmethod
                def prepare(*args):return {'config': spec}, {'config': original}, {'config': b'candidate policy'}
                @staticmethod
                def identity():
                    identity_reads.append('read')
                    if (mode == 'runtime-before-compensation' and len(identity_reads) >= 2) or \
                       (mode == 'runtime-after-compensation' and len(identity_reads) >= 3):
                        return b'replaced-process-image'
                    return b'same-process-image'
                @staticmethod
                def validate_before(output):pass
                @staticmethod
                def validate_after():
                    if mode in ('validation', 'runtime-after-compensation'):raise Refusal('synthetic-validation')
                    if mode == 'name-drift':source.unlink();source.write_bytes(b'replacement')
                @staticmethod
                def reload():
                    self.assertTrue((output / 'reload-intent.json').exists())
                    reloads.append('once')
                    if mode == 'reload':raise Refusal('synthetic-timeout')
                    if mode == 'interrupt':raise KeyboardInterrupt()
            def writing(fds, contents):
                self.assertEqual(parent_syncs, ['synced'])
                self.assertTrue((output / 'source-write-intent.json').exists())
                if mode == 'partial':
                    write_fd(fds['config'], b'candi');raise Refusal('synthetic-write-failed')
                write_files(fds, contents)
            original_read = Path.read_text
            def read_text(p, *a, **kw):return MACHINE_ID if str(p) == '/etc/machine-id' else original_read(p, *a, **kw)
            with patch.object(flow.os, 'geteuid', return_value=0), patch.object(Path, 'read_text', read_text), \
                 patch.object(flow, 'private_ancestry'), patch.object(flow, 'pin', side_effect=pin), \
                 patch.object(flow, 'open_pinned', side_effect=opened), patch.object(flow, 'recheck_names', side_effect=recheck), \
                 patch.object(flow, 'write_files', side_effect=writing), \
                 patch.object(flow.os, 'fsync', side_effect=syncing):
                if mode == 'success':flow.install(Component, digest(original), *spec['identity'], output)
                else:
                    with self.assertRaises((Refusal, KeyboardInterrupt)):
                        flow.install(Component, digest(original), *spec['identity'], output)
                if mode == 'partial':
                    observation = flow.reconcile(output)
                    self.assertEqual(observation['sourceStates'], {'config': 'partial-unknown'})
                    self.assertFalse(observation['effects'])
                with self.assertRaises(FileExistsError):
                    flow.install(Component, digest(original), *spec['identity'], output)
            self.assertEqual((output / 'original.config').read_bytes(), original)
            self.assertEqual((output / 'candidate.config').read_bytes(), b'candidate policy')
            self.assertEqual((output / 'receipt.json').exists(), mode == 'success')
            self.assertEqual(len(reloads), 1 if mode in ('success', 'reload', 'interrupt') else 0)
            if mode == 'validation':
                self.assertEqual(source.read_bytes(), original)
                self.assertTrue((output / 'restored-before-reload.json').exists())
            if mode in ('reload', 'interrupt'):
                self.assertEqual(source.read_bytes(), b'candidate policy')
                self.assertEqual(json.loads((output / 'failure.json').read_text())['phase'], 'reload-unknown')
            if mode == 'name-drift':self.assertEqual(source.read_bytes(), b'replacement')
            if mode == 'runtime-before-compensation':
                self.assertEqual(source.read_bytes(), b'candidate policy')
                self.assertFalse((output / 'restored-before-reload.json').exists())
            if mode == 'runtime-after-compensation':
                self.assertEqual(source.read_bytes(), original)
                self.assertFalse((output / 'restored-before-reload.json').exists())
                self.assertTrue((output / 'failure.json').exists())

    def test_attempt_parent_sync_failure_refuses_before_source_effects(self):
        with tempfile.TemporaryDirectory(prefix='TEST-hn-route-parent-') as directory:
            output = Path(directory) / 'result'
            with patch.object(flow.os, 'geteuid', return_value=0), \
                 patch.object(Path, 'read_text', return_value=MACHINE_ID), \
                 patch.object(flow, 'private_ancestry'), patch.object(flow, 'pin') as pin, \
                 patch.object(flow, 'write_files') as writing, \
                 patch.object(flow.os, 'fsync', side_effect=OSError('parent sync failed')):
                with self.assertRaisesRegex(OSError, 'parent sync failed'):
                    flow.install(None, '', 0, 0, output)
                self.assertTrue(output.is_dir())
                pin.assert_not_called()
                writing.assert_not_called()

    def test_success_durable_intents_one_reload_same_source(self):self.exercise('success')
    def test_pre_reload_validation_restores_exact_original(self):self.exercise('validation')
    def test_reload_failure_no_rollback_no_retry(self):self.exercise('reload')
    def test_reload_interruption_stays_unknown(self):self.exercise('interrupt')
    def test_partial_write_requires_read_only_reconciliation(self):self.exercise('partial')
    def test_replaced_name_refuses_without_overwriting_replacement(self):self.exercise('name-drift')
    def test_runtime_replacement_preserves_candidate_without_compensation(self):self.exercise('runtime-before-compensation')
    def test_runtime_drift_after_restore_cannot_record_restored_success(self):self.exercise('runtime-after-compensation')
