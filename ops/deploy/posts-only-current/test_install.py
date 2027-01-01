"""Production installer behavior on private temporary files only."""
import contextlib
import fcntl
import importlib.util
import io
import itertools
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
import prepare  # noqa: E402

spec = importlib.util.spec_from_file_location('posts_slot_install', ROOT / 'install.py')
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)
check_image = installer.image_ready


class SlotInstallerTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='TEST-posts-slot-install-')
        self.root = Path(self.tmp.name)
        self.state = self.root / 'state'; self.state.mkdir(mode=0o700)
        (self.state / '.posts-once.lock').touch(mode=0o600)
        self.fence = self.root / 'fence'; self.fence.write_bytes(b'fixture fence'); self.fence.chmod(0o755)
        files = {'policy': b'fixed policy', 'bootstrap': ('bootstrap ' + prepare.OLD_IMAGE).encode(),
                 'admission': ('admission ' + prepare.OLD_IMAGE).encode()}
        files['router'] = ('router ' + prepare.OLD_IMAGE + ' ' + prepare.digest(files['bootstrap']) + ' ' + prepare.digest(files['policy'])).encode()
        files['physical'] = ('physical ' + ' '.join(prepare.digest(files[n]) for n in ('router','bootstrap','admission','policy'))).encode()
        files['stage'] = ('stage ' + ' '.join(prepare.digest(files[n]) for n in ('physical','admission'))).encode()
        self.modes = {'router':0o755,'policy':0o755,'admission':0o600,'bootstrap':0o644,'physical':0o644,'stage':0o755}
        self.pins = {}
        for name, content in files.items():
            path = self.root / name; path.write_bytes(content); path.chmod(self.modes[name])
            self.pins[name] = (str(path), self.modes[name], prepare.digest(content))
        self.files = files
        self.patches = [mock.patch.object(prepare, 'PREIMAGES', self.pins),
                        mock.patch.object(installer, 'STATE', self.state),
                        mock.patch.object(installer, 'FENCE', self.fence),
                        mock.patch.object(installer, 'FENCE_SHA', prepare.digest(b'fixture fence')),
                        mock.patch.object(installer, 'OWNER_UID', os.getuid()),
                        mock.patch.object(installer, 'safe_ancestors'),
                        mock.patch.object(installer, 'assert_host'),
                        mock.patch.object(installer, 'image_ready')]
        for patch in self.patches: patch.start()
        self.addCleanup(self.cleanup)

    def cleanup(self):
        for patch in reversed(self.patches): patch.stop()
        self.tmp.cleanup()

    def test_install_preserves_policy_and_publishes_all_expected_pins(self):
        expected = prepare.render(self.files, 'a'*64)
        with mock.patch.object(installer, 'native_admission') as admission, contextlib.redirect_stdout(io.StringIO()) as out:
            installer.install('a'*64,'b'*40,'123')
        self.assertEqual(admission.call_count,2)
        for name,(path,mode,_) in self.pins.items():
            self.assertEqual(Path(path).read_bytes(),expected[name])
            self.assertEqual(stat.S_IMODE(Path(path).stat().st_mode),mode)
        result=json.loads(out.getvalue()); backup=Path(result['backup'])
        self.assertEqual((backup/'installed').read_text(),'current-slot release installed\n')
        for name in installer.CHANGED: self.assertEqual((backup/(name+'.before')).read_bytes(),self.files[name])

    def test_mixed_pin_generations_fail_the_modeled_dependency_graph(self):
        after = prepare.render(self.files, 'a'*64)
        for flags in itertools.product((False,True),repeat=len(installer.CHANGED)):
            current = dict(self.files)
            current.update({name:(after[name] if flag else self.files[name]) for name,flag in zip(installer.CHANGED,flags)})
            checks = ((current['stage'],'physical'),(current['stage'],'admission'),
                      (current['physical'],'router'),(current['physical'],'policy'),(current['physical'],'bootstrap'),
                      (current['physical'],'admission'),(current['router'],'policy'),(current['router'],'bootstrap'))
            hashes_match = all(prepare.digest(current[name]).encode() in source for source,name in checks)
            images = [image for image in (prepare.OLD_IMAGE,'a'*64) if image.encode() in current['router']]
            accepted = hashes_match and len(images)==1 and all(images[0].encode() in current[name] for name in ('bootstrap','admission'))
            self.assertEqual(accepted, len(set(flags))==1, flags)

    def test_post_install_admission_failure_restores_every_original(self):
        with mock.patch.object(installer, 'native_admission', side_effect=[None,ValueError('fixture refusal'),None]):
            with self.assertRaisesRegex(ValueError,'fixture refusal'):
                installer.install('a'*64,'b'*40,'123')
        for name,(path,mode,_) in self.pins.items():
            self.assertEqual(Path(path).read_bytes(),self.files[name])
            self.assertEqual(stat.S_IMODE(Path(path).stat().st_mode),mode)
        self.assertFalse(list(self.root.glob('.posts-slot-*')))

    def test_tampered_preimage_is_rejected_before_publication(self):
        (self.root/'router').write_bytes(b'tampered')
        with mock.patch.object(installer, 'native_admission'):
            with self.assertRaisesRegex(ValueError,'preimage changed'):
                installer.install('a'*64,'b'*40,'123')
        self.assertEqual((self.root/'policy').read_bytes(),self.files['policy'])
        self.assertFalse(list(self.state.glob('posts-current-slot-release-*')))

    def test_native_lock_contention_refuses_before_publication(self):
        with open(self.state / '.posts-once.lock', 'r+b') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.assertRaises(BlockingIOError):
                installer.install('a'*64,'b'*40,'123')
        self.assertFalse(list(self.state.glob('posts-current-slot-release-*')))
        for name,(path,_,_) in self.pins.items(): self.assertEqual(Path(path).read_bytes(),self.files[name])

    def test_recovery_refuses_unrecognized_live_file_before_any_restore(self):
        with mock.patch.object(installer, 'native_admission'), contextlib.redirect_stdout(io.StringIO()):
            installer.install('a'*64,'b'*40,'123')
        backup, = self.state.glob('posts-current-slot-release-*')
        router = self.root/'router'; router.write_bytes(b'unrecognized')
        observed = {name:Path(path).read_bytes() for name,(path,_,_) in self.pins.items()}
        with mock.patch.object(installer, 'native_admission'), mock.patch.object(installer, 'recovery_quiescent'):
            with self.assertRaisesRegex(ValueError, 'unrecognized live pin'):
                installer.recover(str(backup))
        self.assertEqual({name:Path(path).read_bytes() for name,(path,_,_) in self.pins.items()},observed)

    def test_image_identity_requires_exact_source_run_and_platform(self):
        image = {'Id':'sha256:'+'a'*64, 'Os':'linux', 'Architecture':'amd64',
                 'Config':{'Labels':{'org.opencontainers.image.revision':'b'*40, 'social-monitor.ci-run-id':'123'}},
                 'Descriptor':{'digest':'sha256:'+'a'*64,'mediaType':'application/vnd.oci.image.manifest.v1+json'},
                 'RootFS':{'Type':'layers','Layers':['sha256:'+'c'*64]}}
        with mock.patch.object(installer.subprocess, 'run', return_value=SimpleNamespace(stdout=json.dumps([image]))):
            check_image('a'*64,'b'*40,'123')
            with self.assertRaisesRegex(ValueError, 'identity mismatch'): check_image('a'*64,'c'*40,'123')
            with self.assertRaisesRegex(ValueError, 'identity mismatch'): check_image('a'*64,'b'*40,'124')

    def test_recovery_requires_idle_service_closed_role_and_no_container(self):
        quiet = SimpleNamespace(stdout='ActiveState=inactive\nSubState=dead\nJob=\n')
        with mock.patch.object(installer.subprocess, 'run', side_effect=[quiet,SimpleNamespace(stdout='closed\n'),SimpleNamespace(stdout='')]) as run:
            installer.recovery_quiescent()
            sql = run.call_args_list[1].args[0][-1]
            self.assertIn("pg_control_system()", sql)
            self.assertIn("7688442011877063482", sql)
            self.assertIn("datname='social_monitor' AND oid=21368", sql)
            self.assertEqual(run.call_args_list[1].kwargs['env'], installer.SAFE_ENV)
        with mock.patch.object(installer.subprocess, 'run', side_effect=[quiet,SimpleNamespace(stdout='unsafe\n')]):
            with self.assertRaisesRegex(ValueError, 'role is not closed'): installer.recovery_quiescent()
        with mock.patch.object(installer.subprocess, 'run', side_effect=[quiet,SimpleNamespace(stdout='closed\n'),SimpleNamespace(stdout='social-posts-fixture\n')]):
            with self.assertRaisesRegex(ValueError, 'container remains'): installer.recovery_quiescent()

    @unittest.skipUnless(hasattr(os, 'fork'), 'requires a disposable child process')
    def test_interrupted_install_recovers_under_lock_and_can_resume_recovery(self):
        for phase in ('stage', 'publish'):
            for cut in range(1, 6):
                known = set(self.state.glob('posts-current-slot-release-*'))
                pid = os.fork()
                if pid == 0:
                    replace, create = os.replace, installer.create
                    count = 0
                    def crash_replace(source, target):
                        nonlocal count
                        replace(source, target)
                        count += 1
                        if phase == 'publish' and count == cut: os._exit(91)
                    def crash_create(path, data, mode):
                        nonlocal count
                        create(path, data, mode)
                        if phase == 'stage' and path.name.startswith('.posts-slot-'):
                            count += 1
                            if count == cut: os._exit(91)
                    with mock.patch.object(installer, 'native_admission'), mock.patch.object(installer.os, 'replace', crash_replace), mock.patch.object(installer, 'create', crash_create):
                        installer.install('a'*64, 'b'*40, '123')
                    os._exit(92)
                _, status = os.waitpid(pid, 0)
                self.assertEqual(os.waitstatus_to_exitcode(status), 91, (phase,cut))
                backup, = set(self.state.glob('posts-current-slot-release-*')) - known
                with self.assertRaisesRegex(ValueError, 'requires recovery'):
                    installer.no_unresolved_release()
                if phase == 'publish' and cut == 3:
                    recovery_pid = os.fork()
                    if recovery_pid == 0:
                        replace = os.replace
                        def interrupted_recovery(source, target):
                            replace(source, target)
                            os._exit(93)
                        with mock.patch.object(installer, 'native_admission'), mock.patch.object(installer, 'recovery_quiescent'), mock.patch.object(installer.os, 'replace', interrupted_recovery):
                            installer.recover(str(backup))
                        os._exit(94)
                    _, recovery_status = os.waitpid(recovery_pid, 0)
                    self.assertEqual(os.waitstatus_to_exitcode(recovery_status), 93)
                with mock.patch.object(installer, 'native_admission'), mock.patch.object(installer, 'recovery_quiescent'), contextlib.redirect_stdout(io.StringIO()):
                    installer.recover(str(backup))
                    installer.recover(str(backup))
                for name,(path,mode,_) in self.pins.items():
                    self.assertEqual(Path(path).read_bytes(),self.files[name], (phase,cut,name))
                    self.assertEqual(stat.S_IMODE(Path(path).stat().st_mode),mode)
                installer.no_unresolved_release()


if __name__ == '__main__': unittest.main()
