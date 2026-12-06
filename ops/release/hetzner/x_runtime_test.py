"""Linux-root disposable fixture: real native locks/SQLite, simulated Docker only."""
import copy
import fcntl
import json
import os
from pathlib import Path
import signal
import sqlite3
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch
from contract import Denied, atomic, read_json
from controller import Controller
from x_controller import XRelease
from x_host import XHost
from x_test_support import image_bundle, DockerModel, SHA, RUN, ATTEMPT, OLD, OLD_ID, SERVICE


@unittest.skipUnless(sys.platform == 'linux' and os.geteuid() == 0, 'Linux root custody fixture required')
class XRuntime(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='TEST-x-component-', dir=Path(__file__).resolve().parent)
        self.root = Path(self.temp.name)
        state, runtime, launch = (self.root / name for name in ('state', 'runtime', 'launch'))
        for path in (state, runtime, launch): path.mkdir(mode=0o700)
        for name in ('transactions', 'admissions', 'inbox', 'receipts'): (state / name).mkdir(mode=0o700)
        (launch / 'x-launch.lock').touch(mode=0o644)
        (launch / 'x-launch-state.v1').write_text('version=social-monitor-x-launch-hold-v1\nphase=allowed\n')
        (launch / 'x-launch-state.v1').chmod(0o644)
        self.launch = launch
        self.db = runtime / 'state.db'
        with sqlite3.connect(self.db) as db:
            db.executescript('CREATE TABLE accounts(id INTEGER,busy INTEGER,lease_id TEXT,lease_run_id TEXT,'
                'lease_worker_id TEXT,lease_acquired_at TEXT,lease_expires_at TEXT);'
                'INSERT INTO accounts VALUES(1,0,NULL,NULL,NULL,NULL,NULL);'
                'CREATE TABLE posts(body TEXT);INSERT INTO posts VALUES("synthetic preserved post");')
        os.chown(self.db, 1000, 1000); self.db.chmod(0o600)
        self.run_lock = Path(str(self.db) + '.social-monitor-run.lock')
        self.run_lock.touch(mode=0o600); os.chown(self.run_lock, 1000, 1000)
        bundle, image, checksum = image_bundle(self.root)
        self.item = {'sha': SHA, 'ci_run_id': RUN, 'ci_run_attempt': ATTEMPT, 'image_id': image,
                     'archive_sha256': checksum, 'archive_bytes': bundle.stat().st_size}
        self.docker = DockerModel(self.root, self.item)
        self.core = Controller({**self.docker.c, 'state': str(state), 'inbox': str(state / 'inbox'),
                                'max_archive_bytes': 10_000_000_000}, self.docker)
        self.engine = XRelease(self.core); self.engine.initialize()
        self.docker.x_configuration.update(initial_runtime_sha256=XHost.policy(self.docker.value, self.docker.before, {self.docker.network['Name']: self.docker.network}),
                                           baseline_model_sha256=self.docker.compose_fingerprint())
        self.x_conf = self.root / 'x-component.conf'
        self.x_conf.write_text(json.dumps(self.docker.x_configuration)); self.x_conf.chmod(0o600)
        def model_host(config):
            return SimpleNamespace(c=config, compose=self.docker.compose, model=self.docker.model,
                compose_fingerprint=self.docker.compose_fingerprint, command=self.docker.command)
        self.patches = [patch('x_host.RUNTIME', runtime), patch('x_host.LAUNCH', launch),
                        patch('x_config.CONFIG', self.x_conf), patch('x_config.MODEL', self.docker.baseline),
                        patch('x_config.LEGACY_ROOTS', tuple(self.docker.x_roots)),
                        patch('x_config.INITIAL_CONTAINER', OLD_ID), patch('x_config.INITIAL_IMAGE', OLD),
                        patch('x_config.INITIAL_CONFIG_HASH', self.docker.value['Config']['Labels']['com.docker.compose.config-hash']),
                        patch('x_host.XModelHost', side_effect=model_host)]
        for item in self.patches: item.start()
        self.signal = signal.signal(signal.SIGTERM, lambda *args: None)
        with bundle.open('rb') as stream:
            self.engine.receive([SHA, RUN, ATTEMPT, checksum, image, str(bundle.stat().st_size)], stream)
        self.key = SHA + '-' + RUN
        self.engine.admit(self.key)
        self.original_db = self.db.read_bytes()
        self.original_non_targets = copy.deepcopy(self.docker.non_targets)

    def tearDown(self):
        signal.signal(signal.SIGTERM, self.signal)
        for item in reversed(self.patches): item.stop()
        self.temp.cleanup()

    def test_activate_and_rollback_preserve_state_runtime_and_all_non_targets(self):
        receipt = self.engine.activate(self.key)
        self.assertEqual(receipt['scope'], [SERVICE])
        self.assertEqual(receipt['outcome'], 'activated')
        self.assertNotEqual(self.docker.value['Id'], OLD_ID)
        self.assertEqual(self.docker.non_targets, self.original_non_targets)
        self.assertEqual(self.db.read_bytes(), self.original_db)
        self.assertFalse(any('session_refresh' in str(command) for command in self.docker.commands))
        rolled = self.engine.activate(self.key, rollback=True)
        self.assertEqual(rolled['active_image_id'], OLD)
        self.assertEqual(self.docker.non_targets, self.original_non_targets)
        self.assertEqual(self.db.read_bytes(), self.original_db)
        self.assertEqual(self.docker.effects.count('kill'), 2)

    def test_held_phase_and_active_leases_deny_before_runtime_effects(self):
        (self.launch / 'x-launch-state.v1').write_text('version=social-monitor-x-launch-hold-v1\nphase=held\n')
        with self.assertRaisesRegex(Denied, 'x-launch-held'): self.engine.activate(self.key)
        self.assertEqual(self.docker.effects, [])
        (self.launch / 'x-launch-state.v1').write_text('version=social-monitor-x-launch-hold-v1\nphase=allowed\n')
        with sqlite3.connect(self.db) as db: db.execute('UPDATE accounts SET lease_id="fixture-lease"')
        with self.assertRaisesRegex(Denied, 'x-active-lease'): self.engine.activate(self.key)
        self.assertEqual(self.docker.effects, [])

    def test_native_run_lock_and_foreground_launch_owner_deny_cutover(self):
        for path in (self.run_lock, self.launch / 'x-launch.lock'):
            with path.open('rb') as owner:
                fcntl.flock(owner.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                with self.assertRaisesRegex(Denied, 'x-ownership-unavailable'): self.engine.activate(self.key)
                self.assertEqual(self.docker.effects, [])

    def test_unknown_journal_and_non_target_drift_deny_before_effects(self):
        path = self.engine.path('transactions', self.key)
        atomic(path, {'admission': self.engine.admission(self.key), 'phase': 'unknown',
                      'direction': 'activate', 'outcome': None, 'origin_id': OLD_ID,
                      'started_at_ns': 123456789})
        with self.assertRaisesRegex(Denied, 'x-journal-unknown'): self.engine.activate(self.key)
        self.assertEqual(self.docker.effects, [])
        path.unlink()
        self.docker.non_targets['api']['id'] = 'unexpected-api'
        with self.assertRaisesRegex(Denied, 'x-non-target-changed'): self.engine.activate(self.key)
        self.assertEqual(self.docker.effects, [])

    def test_pre_stop_rollback_preserves_the_live_original_container(self):
        path = self.engine.path('transactions', self.key)
        admission = self.engine.admission(self.key)
        atomic(path, {'admission': admission, 'phase': 'prepared', 'direction': 'activate',
                      'origin_id': OLD_ID, 'started_at_ns': 123456789, 'outcome': None})
        self.assertEqual(self.engine.activate(self.key, rollback=True)['outcome'], 'rolled-back')
        self.assertEqual(self.docker.value['Id'], OLD_ID)
        self.assertNotIn('kill', self.docker.effects); self.assertNotIn('create', self.docker.effects)
        self.assertEqual(self.db.read_bytes(), self.original_db)

    def test_rollback_waits_for_original_stop_and_recover_keeps_direction(self):
        self.docker.hold_stop = True
        self.assertEqual(self.engine.activate(self.key)['phase'], 'draining')
        self.assertEqual(self.engine.activate(self.key, rollback=True)['phase'], 'draining')
        tx = read_json(self.engine.path('transactions', self.key))
        self.assertEqual((tx['direction'], tx['phase']), ('rollback', 'stop-intent'))
        self.assertFalse(self.engine.path('receipts', self.key + '-rollback').exists())
        self.assertEqual(self.docker.effects.count('kill'), 1)
        self.docker.hold_stop = False
        self.docker.value['State'].update(Running=False, Status='exited', ExitCode=0)
        self.assertEqual(self.engine.recover(self.key)['outcome'], 'rolled-back')
        self.assertEqual(self.docker.effects.count('kill'), 1)

    def test_journaled_candidate_cannot_be_substituted_before_rollback(self):
        self.docker.fail_start_after_effect = True
        with self.assertRaises(RuntimeError): self.engine.activate(self.key)
        self.docker.value['Id'] = 'e' * 64
        before = list(self.docker.effects)
        with self.assertRaisesRegex(Denied, 'x-rollback-target-drift'):
            self.engine.activate(self.key, rollback=True)
        self.assertEqual(self.docker.effects, before)

    def test_recover_never_starts_an_admitted_only_release_or_replays_start(self):
        with self.assertRaisesRegex(Denied, 'x-recover-unstarted'): self.engine.recover(self.key)
        original = self.docker.docker
        def fail_before_start(*args):
            if args[0] == 'start': raise RuntimeError('synthetic pre-start interruption')
            return original(*args)
        with patch.object(self.docker, 'docker', side_effect=fail_before_start):
            with self.assertRaises(RuntimeError): self.engine.activate(self.key)
        with self.assertRaisesRegex(Denied, 'x-start-unobserved'): self.engine.recover(self.key)
        self.assertNotIn('start', self.docker.effects)
        self.assertEqual(self.engine.activate(self.key, rollback=True)['outcome'], 'rolled-back')

    def test_failed_stop_restores_original_restart_policy_without_claiming_drain(self):
        self.docker.value['State']['ExitCode'] = 7
        with self.assertRaisesRegex(Denied, 'x-graceful-stop-unproved'): self.engine.activate(self.key)
        self.assertEqual(self.docker.value['HostConfig']['RestartPolicy'],
                         self.engine.admission(self.key)['restart_policy'])
        self.assertEqual(self.docker.effects.count('kill'), 1)
        self.assertFalse(self.engine.path('receipts', self.key).exists())

    def test_known_signal_preparation_refusal_can_preserve_the_original_on_rollback(self):
        with patch('x_host.WorkerHost.signal_ready', return_value=False):
            with self.assertRaisesRegex(Denied, 'x-graceful-signal-unavailable'):
                self.engine.activate(self.key)
        tx = read_json(self.engine.path('transactions', self.key))
        self.assertEqual(tx['phase'], 'prepared')
        self.assertEqual(self.engine.activate(self.key, rollback=True)['outcome'], 'rolled-back')
        self.assertEqual(self.docker.value['Id'], OLD_ID)
        self.assertNotIn('kill', self.docker.effects)

    def test_failed_candidate_startup_rolls_back_without_a_second_stop(self):
        self.docker.fail_start_after_effect = True
        with self.assertRaises(RuntimeError):
            self.engine.activate(self.key)
        self.docker.value['State'].update(Running=False, Status='exited', ExitCode=1)
        result = self.engine.activate(self.key, rollback=True)
        self.assertEqual((result['outcome'], result['active_image_id']), ('rolled-back', OLD))
        self.assertEqual(self.docker.effects.count('kill'), 1)
        self.assertEqual(self.docker.effects.count('create'), 2)
        self.assertEqual(self.db.read_bytes(), self.original_db)

    def test_app_release_keeps_verification_but_explicitly_closes_old_rollback_window(self):
        receipt = self.engine.activate(self.key)
        self.docker.non_targets['api']['id'] = 'api-next-release'
        self.assertEqual(self.engine.current(self.key)[2]['id'], receipt['container_id'])
        self.assertEqual(self.engine.recover(self.key), receipt)
        before = list(self.docker.effects)
        with self.assertRaisesRegex(Denied, 'x-rollback-window-closed'):
            self.engine.activate(self.key, rollback=True)
        self.assertEqual(self.docker.effects, before)

    def test_network_resource_drift_denies_before_effects_and_wrong_candidate_never_starts(self):
        resource = copy.deepcopy(self.docker.network)
        for change in ({'Id': '2' * 64}, {'Options': {'fixture': 'changed'}}):
            self.docker.network.update(change)
            with self.assertRaises(Denied): self.engine.activate(self.key)
            self.assertEqual(self.docker.effects, [])
            self.docker.network = copy.deepcopy(resource)
        self.docker.fail_create_after_effect = True
        with self.assertRaises(RuntimeError): self.engine.activate(self.key)
        attachment = self.docker.value['NetworkSettings']['Networks']
        correct = copy.deepcopy(attachment)
        attachment['wrong-project'] = attachment.pop(resource['Name'])
        with self.assertRaisesRegex(Denied, 'x-network-attachment'): self.engine.activate(self.key)
        self.assertNotIn('start', self.docker.effects)
        self.assertEqual(self.db.read_bytes(), self.original_db)
        self.docker.value['NetworkSettings']['Networks'] = correct
        self.assertEqual(self.engine.activate(self.key, rollback=True)['outcome'], 'rolled-back')
        self.assertEqual(self.db.read_bytes(), self.original_db)

    def test_legacy_owner_and_qualified_projection_pins_deny_unrecognized_owners(self):
        self.docker.value['Id'] = 'e' * 64
        with self.assertRaisesRegex(Denied, 'x-legacy-owner-binding'): self.engine.activate(self.key)
        self.assertEqual(self.docker.effects, [])
        self.docker.value['Id'] = OLD_ID
        changed = {**self.docker.x_configuration, 'baseline_model_sha256': 'sha256:' + '0' * 64}
        self.x_conf.write_text(json.dumps(changed))
        with self.assertRaisesRegex(Denied, 'x-qualified-model-changed'): self.engine.activate(self.key)
        self.assertEqual(self.docker.effects, [])

    def test_x_model_config_drift_and_absence_deny_only_x_intents(self):
        original = copy.deepcopy(self.core.c)
        other = self.root / 'other-project'; other.mkdir()
        changed = {**self.docker.x_configuration, 'project_directory': str(other)}
        self.x_conf.write_text(json.dumps(changed))
        with self.assertRaisesRegex(Denied, 'x-compose-changed'): self.engine.activate(self.key)
        self.assertEqual(self.docker.effects, []); self.assertEqual(self.core.c, original)
        self.x_conf.unlink()
        with self.assertRaisesRegex(Denied, 'x-component-unconfigured'):
            self.engine.dispatch('verify', [SHA, RUN], None)
        self.core.exclusive('cohort-' + 'f' * 40 + '-999')

    def test_interrupted_create_and_start_are_observed_without_replay(self):
        self.docker.fail_create_after_effect = True
        with self.assertRaises(RuntimeError): self.engine.activate(self.key)
        self.assertEqual(self.docker.effects.count('create'), 1)
        self.docker.fail_start_after_effect = True
        with self.assertRaises(RuntimeError): self.engine.activate(self.key)
        self.assertEqual(self.docker.effects.count('start'), 1)
        self.assertEqual(self.engine.activate(self.key)['outcome'], 'activated')
        self.assertEqual(self.docker.effects.count('create'), 1)
        self.assertEqual(self.docker.effects.count('start'), 1)
        self.assertEqual(self.db.read_bytes(), self.original_db)

    def test_rollback_of_interrupted_created_candidate_preserves_database(self):
        self.docker.fail_create_after_effect = True
        with self.assertRaises(RuntimeError): self.engine.activate(self.key)
        self.assertEqual(self.engine.activate(self.key, rollback=True)['outcome'], 'rolled-back')
        self.assertEqual(self.docker.value['Image'], OLD)
        self.assertEqual(self.db.read_bytes(), self.original_db)

    def test_explicit_refresh_exactly_once_and_unknown_result_fences_all_release_effects(self):
        self.engine.activate(self.key)
        with patch.object(self.engine.host, 'refresh', return_value='unchanged') as refresh:
            first = self.engine.refresh(self.key, 'fixture_handle', '456')
            self.assertEqual(self.engine.refresh(self.key, 'fixture_handle', '456'), first)
            self.assertEqual(refresh.call_count, 1)
        with patch.object(self.engine.host, 'refresh', side_effect=RuntimeError('synthetic interruption')):
            with self.assertRaises(RuntimeError): self.engine.refresh(self.key, 'fixture_handle', '457')
        for action in (lambda: self.engine.refresh(self.key, 'fixture_handle', '457'),
                       lambda: self.engine.activate(self.key, rollback=True),
                       lambda: self.core.exclusive('cohort-' + self.key)):
            with self.assertRaisesRegex(Denied, 'x-refresh-unknown'): action()
        self.assertEqual(read_json(self.engine.path('refresh', self.key + '-457'))['phase'], 'intent')
        self.assertEqual(self.db.read_bytes(), self.original_db)


if __name__ == '__main__': unittest.main()
