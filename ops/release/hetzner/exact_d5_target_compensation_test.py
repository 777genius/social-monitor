"""Journaled availability compensation; Docker/SQL transport is synthetic only."""
import copy
from datetime import datetime, timezone
import itertools
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

from cohort_controller import CohortRelease
from cohort_host import TARGETS
from contract import Denied, atomic, digest, read_json
from frontend_host import MOUNTS
from worker_host import SERVICE
import exact_d5_target_policy as policy
import exact_d5_target_publications as publications
import exact_d5_target_rollback as rollback


def timestamp(ns):
    return datetime.fromtimestamp(ns / 1_000_000_000, timezone.utc).isoformat()


class CompensationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.serial = 0
        self.clock = itertools.count(1_797_000_000_000_000_000, 1_000_000_000)
        clock = patch.object(rollback.time, 'time_ns', side_effect=lambda: next(self.clock))
        clock.start(); self.addCleanup(clock.stop)
        sql = patch.object(publications.IdentityLease, 'command', side_effect=self.observation)
        sql.start(); self.addCleanup(sql.stop)
        self.reset()

    def reset(self):
        self.serial += 1
        core = Mock(); core.state = Path(self.tmp.name) / str(self.serial)
        core.c = {'backup_identity': {'system_identifier': '1111111111111111111'}}
        core.binding.side_effect = lambda admission: dict(policy.TARGET_BINDING)
        self.cohort = CohortRelease(core, Mock())
        for family in ('transactions', 'receipts'):
            (self.cohort.root / family).mkdir(parents=True, mode=0o700)
        self.key = policy.TARGET_BINDING['sha'] + '-' + policy.TARGET_BINDING['ci_run_id']
        self.path = self.cohort.path('transactions', self.key)
        self.receipt_path = self.cohort.path('receipts', self.key)
        sources = {target: '/synthetic/frontend/' + str(index) for index, target in enumerate(MOUNTS)}
        self.values = {}
        for index, service in enumerate(TARGETS, 1):
            image = 'sha256:' + 'f' * 64 if service == 'frontend' else policy.TARGET_BINDING['image_id']
            self.values[service] = {
                'Id': str(index) * 64, 'Image': image, 'RestartCount': 4 if service == 'api' else 0,
                'Config': {'Image': image, 'Labels': {}, 'Env': ['MODE=fixture']},
                'HostConfig': {'RestartPolicy': {'Name': 'unless-stopped', 'MaximumRetryCount': 0},
                               'OomKillDisable': None},
                'Mounts': [{'Type': 'bind', 'RW': False, 'Destination': target, 'Source': source}
                           for target, source in sources.items()] if service == 'frontend' else [],
                'State': {'Pid': index + 100, 'StartedAt': '2026-01-01T00:00:00Z',
                    'FinishedAt': '0001-01-01T00:00:00Z', 'Running': True, 'Restarting': False,
                    'Status': 'running', 'ExitCode': 0, 'OOMKilled': False},
            }
        self.targets = {service: {'id': value['Id'], 'image': value['Image'], 'running': True}
                        for service, value in self.values.items()}
        self.admission = {**policy.TARGET_BINDING,
            'previous_container_ids': {service: 'a' * 64 for service in TARGETS},
            'runtime_sha256': {service: self.cohort.policy(value, service)
                               for service, value in self.values.items()},
            'restart_policy': copy.deepcopy(self.values['jev-intelligence-worker']['HostConfig']['RestartPolicy']),
            'snapshot_sha256': 'sha256:' + 'b' * 64, 'compose_hash': 'sha256:' + 'c' * 64,
            'desired_sources': sources}
        self.tx = {'direction': 'rollback', 'phase': 'restart-policy', 'outcome': None,
                   'origin_ids': {service: value['id'] for service, value in self.targets.items()}}
        receipt = {'schema': 'social-monitor-cohort-release-receipt-v1', **policy.TARGET_BINDING,
            'outcome': 'activated', 'scope': list(TARGETS), 'target_container_ids': self.tx['origin_ids'],
            'active_image_ids': {service: value['image'] for service, value in self.targets.items()},
            'active_sources': sources, **{name: self.admission[name] for name in
                ('runtime_sha256', 'snapshot_sha256', 'compose_hash')}}
        atomic(self.receipt_path, receipt, immutable=True); atomic(self.path, self.tx)
        self.cohort.observe = Mock(side_effect=lambda *a, **kw: ({}, copy.deepcopy(self.targets), copy.deepcopy(self.values)))
        self.cohort.seal = Mock()
        self.cohort.host.worker.signal_ready = Mock(return_value=True)
        self.cohort.capability = Mock(return_value=None)
        core.host.probe.return_value = True
        core.host.docker.side_effect = self.docker
        self.payload = 0; self.race = True; self.start_fault = None
        self.after_stop = lambda: None; self.after_start = lambda: None
        self.census_fault = None; self.census_changes = {}; self.snapshots = 0

    def observation(self, *args, **kwargs):
        self.snapshots += 1
        stopped = not self.values['api']['State']['Running']
        if stopped and self.census_fault:
            raise self.census_fault
        value = {'version': 1, 'system_identifier': '1111111111111111111', 'database': 'social_monitor',
            'port': '5432', 'observer_role': 'postgres', 'complete_visibility': True, 'read_only': True,
            'snapshot': f'{self.snapshots}:{self.snapshots + 1}:', 'observed_at': '2026-12-04T19:00:00Z',
            'tables': 2, 'active': self.payload, 'payloads': self.payload, 'source_references': self.payload,
            'api_sessions': 0 if stopped else 1, 'prepared_transactions': 0}
        if stopped: value.update(self.census_changes)
        return json.dumps(value)

    def prepare(self):
        return self.cohort.publication_rollback_fence(self.tx, self.admission,
            copy.deepcopy(self.targets), copy.deepcopy(self.values), prepare=True)

    def commands(self):
        return [call.args[0] for call in self.cohort.core.host.docker.call_args_list]

    def denied(self):
        with self.assertRaises(Denied) as error: self.prepare()
        return error.exception

    def docker(self, *args):
        saved = read_json(self.path)['publication_fence']
        value = self.values['api']
        if args[0] == 'stop':
            self.assertEqual(args, ('stop', '--time', '60', value['Id']))
            self.assertEqual(saved['mode'], 'stop-intent')
            value['State'].update(Running=False, Status='exited', ExitCode=143, Pid=0,
                FinishedAt=timestamp(saved['intent_ns'] + 100_000_000))
            self.targets['api']['running'] = False
            if self.race: self.payload = 1
            self.after_stop()
        elif args[0] == 'update':
            self.assertEqual(args, ('update', '--restart=no', value['Id']))
            self.assertEqual(saved['mode'], 'terminal-intent')
            self.assertFalse(value['State']['Running'])
            value['HostConfig']['RestartPolicy'] = {'Name': 'no', 'MaximumRetryCount': 0}
        else:
            self.assertEqual(args, ('start', value['Id']))
            self.assertEqual(saved['mode'], 'restart-intent')
            self.assertEqual(saved['rejected_census']['payloads'], 1)
            if self.start_fault == 'before-start': raise Denied('host-command-failed')
            # Explicit Docker start resets RestartCount; FinishedAt may remain.
            value['RestartCount'] = 0
            value['State'].update(Running=True, Status='running', Pid=501, ExitCode=0,
                StartedAt=timestamp(saved['restart_intent_ns'] + 100_000_000))
            self.targets['api']['running'] = True
            self.after_start()
            if self.start_fault == 'lost-ack': raise Denied('host-command-failed')

    def test_known_race_restores_exact_api_once_and_rejects_this_cutover(self):
        other = copy.deepcopy({key: value for key, value in self.values.items() if key != 'api'})
        error = self.denied()
        saved = read_json(self.path)
        self.assertEqual(self.commands(), ['stop', 'start'])
        self.assertEqual(saved['publication_fence']['mode'], 'compensated')
        self.assertEqual(saved['publication_fence_aborts'], [saved['publication_fence']])
        self.assertEqual(saved['publication_fence']['rejected_census']['payloads'], 1)
        self.assertTrue(saved['publication_fence']['quiescence_sha256'].startswith('sha256:'))
        self.assertEqual(error.publication_diagnostic['kind'], 'publication-rollback-compensated')
        self.assertEqual(saved['phase'], 'restart-policy'); self.assertIsNone(saved['outcome'])
        self.assertNotIn('drain', saved); self.assertNotIn('up_intents', saved)
        self.assertEqual(other, {key: value for key, value in self.values.items() if key != 'api'})
        self.cohort.core.host.probe.assert_called_once_with(policy.TARGET_BINDING['image_id'], policy.TARGET_BINDING['sha'])
        self.cohort.seal.assert_any_call(self.admission, rollback=True)
        self.cohort.seal.assert_any_call(self.admission)

    def test_next_attempt_waits_for_withdrawal_and_preserves_abort_audit(self):
        self.denied(); first = copy.deepcopy(read_json(self.path)['publication_fence'])
        self.tx = read_json(self.path)
        self.denied()
        self.assertEqual(self.commands(), ['stop', 'start'])
        self.payload = 0; self.race = False
        self.tx = read_json(self.path)
        self.prepare()
        saved = read_json(self.path)
        self.assertEqual(self.commands(), ['stop', 'start', 'stop'])
        self.assertEqual(saved['publication_fence']['mode'], 'stopped')
        self.assertGreater(saved['publication_fence']['intent_ns'], first['restart_intent_ns'])
        self.assertEqual(saved['publication_fence_aborts'], [first])

    def test_completed_compensation_allows_fresh_fence_after_normal_restart(self):
        for restart_count in (0, 1):
            with self.subTest(restart_count=restart_count):
                self.reset(); self.denied()
                first = copy.deepcopy(read_json(self.path)['publication_fence'])
                started = timestamp(first['compensated_at_ns'] + 100_000_000)
                self.values['api']['State'].update(Pid=601, StartedAt=started)
                self.values['api']['RestartCount'] = restart_count
                if restart_count:
                    self.values['frontend']['State'].update(Pid=602, StartedAt=started)
                    self.values['frontend']['RestartCount'] = 1
                self.tx = read_json(self.path); self.denied()
                self.assertEqual(self.commands(), ['stop', 'start'])
                self.assertEqual(read_json(self.path)['publication_fence'], first)
                self.payload = 0; self.race = False
                self.tx = read_json(self.path); self.prepare()
                saved = read_json(self.path)
                self.assertEqual(self.commands(), ['stop', 'start', 'stop'])
                self.assertEqual(saved['publication_fence']['mode'], 'stopped')
                self.assertEqual(saved['publication_fence']['started_at_sha256'], digest(started))
                self.assertEqual(saved['publication_fence']['restart_count'], restart_count)
                self.assertEqual(saved['publication_fence_aborts'], [first])

    def test_completed_compensation_allows_existing_terminal_recovery(self):
        self.denied(); first = copy.deepcopy(read_json(self.path)['publication_fence'])
        self.values['api']['State'].update(Running=False, Status='exited', ExitCode=0, Pid=0,
            FinishedAt=timestamp(first['compensated_at_ns'] + 100_000_000))
        self.targets['api']['running'] = False
        self.payload = 0; self.race = False
        self.cohort.core.host.probe.reset_mock()
        self.tx = read_json(self.path); self.prepare()
        saved = read_json(self.path)
        self.assertEqual(self.commands(), ['stop', 'start', 'update'])
        self.assertEqual(saved['publication_fence']['mode'], 'terminal-recovery')
        self.assertEqual(saved['publication_fence_aborts'], [first])
        self.cohort.core.host.probe.assert_not_called()
        self.tx = saved; self.prepare()
        self.assertEqual(self.commands(), ['stop', 'start', 'update'])

    def test_fresh_fence_rechecks_current_cohort_receipt_and_abort_history(self):
        for fault in ('api-config', 'worker-policy', 'source', 'other-id', 'effects', 'receipt', 'history'):
            with self.subTest(fault=fault):
                self.reset(); self.denied()
                self.tx = read_json(self.path)
                first = copy.deepcopy(self.tx['publication_fence'])
                self.payload = 0; self.race = False
                if fault == 'api-config': self.values['api']['Config']['Env'] = ['MODE=changed']
                elif fault == 'worker-policy':
                    self.values['jev-intelligence-worker']['HostConfig']['RestartPolicy'] = {'Name': 'no', 'MaximumRetryCount': 0}
                elif fault == 'source': self.values['frontend']['Mounts'][0]['Source'] = '/synthetic/wrong-release'
                elif fault == 'other-id':
                    self.values['frontend']['Id'] = self.targets['frontend']['id'] = 'e' * 64
                elif fault == 'effects': self.tx['drain'] = {}
                elif fault == 'receipt': self.receipt_path.unlink()
                else: self.tx['publication_fence_aborts'][-1]['resumed_process']['pid'] += 1
                self.denied()
                self.assertEqual(self.commands(), ['stop', 'start'])
                self.assertEqual(read_json(self.path)['publication_fence'], first)

    def test_fresh_running_fence_requires_current_process_stability_and_readiness(self):
        for fault in ('pid', 'other-process', 'readiness'):
            with self.subTest(fault=fault):
                self.reset(); self.denied()
                self.tx = read_json(self.path)
                first = copy.deepcopy(self.tx['publication_fence'])
                self.payload = 0; self.race = False
                def probe(*args):
                    if fault != 'readiness':
                        self.values['api' if fault == 'pid' else 'frontend']['State']['Pid'] += 1
                    return fault != 'readiness'
                self.cohort.core.host.probe.side_effect = probe
                self.denied()
                self.assertEqual(self.commands(), ['stop', 'start'])
                self.assertEqual(read_json(self.path)['publication_fence_aborts'], [first])

    def test_fresh_terminal_fence_requires_stable_terminal_state_and_empty_census(self):
        for fault in ('shape', 'process-drift', 'payload'):
            with self.subTest(fault=fault):
                self.reset(); self.denied()
                self.tx = read_json(self.path)
                first = copy.deepcopy(self.tx['publication_fence'])
                self.values['api']['State'].update(Running=False, Status='exited', ExitCode=0, Pid=0,
                    FinishedAt=timestamp(first['compensated_at_ns'] + 100_000_000))
                self.targets['api']['running'] = False
                self.payload = 1 if fault == 'payload' else 0
                if fault == 'shape': self.values['api']['State']['Status'] = 'dead'
                elif fault == 'process-drift':
                    observations = 0
                    def observe(*args, **kwargs):
                        nonlocal observations
                        observations += 1
                        if observations == 2:
                            self.values['api']['State']['FinishedAt'] = timestamp(first['compensated_at_ns'] + 200_000_000)
                        return {}, copy.deepcopy(self.targets), copy.deepcopy(self.values)
                    self.cohort.observe.side_effect = observe
                self.cohort.core.host.probe.reset_mock()
                self.denied()
                self.assertEqual(self.commands(), ['stop', 'start'])
                self.assertEqual(read_json(self.path)['publication_fence_aborts'], [first])
                self.cohort.core.host.probe.assert_not_called()

    def test_unresolved_restart_intent_keeps_its_original_process_guards(self):
        for fault in ('policy-restart', 'other-process'):
            with self.subTest(fault=fault):
                self.reset(); self.start_fault = 'lost-ack'; self.denied()
                self.tx = read_json(self.path)
                self.payload = 0; self.race = False
                if fault == 'policy-restart': self.values['api']['RestartCount'] = 1
                else: self.values['frontend']['State']['Pid'] += 1
                self.denied()
                self.assertEqual(self.commands(), ['stop', 'start'])
                self.assertEqual(read_json(self.path)['publication_fence']['mode'], 'restart-intent')
                self.assertNotIn('publication_fence_aborts', read_json(self.path))

    def test_start_lost_ack_replay_observes_and_never_starts_twice(self):
        self.start_fault = 'lost-ack'; self.denied()
        self.tx = read_json(self.path)
        self.assertEqual(self.tx['publication_fence']['mode'], 'restart-intent')
        error = self.denied()
        self.assertEqual(self.commands(), ['stop', 'start'])
        self.assertEqual(error.publication_diagnostic['kind'], 'publication-rollback-compensated')
        self.assertEqual(read_json(self.path)['publication_fence']['mode'], 'compensated')

    def test_unobserved_start_is_not_retried(self):
        self.start_fault = 'before-start'; self.denied()
        self.tx = read_json(self.path); self.start_fault = None
        self.denied()
        self.assertEqual(self.commands(), ['stop', 'start'])
        self.assertEqual(read_json(self.path)['publication_fence']['mode'], 'restart-intent')
        self.cohort.core.host.probe.assert_not_called()

    def test_readiness_wait_is_observation_only(self):
        self.cohort.core.host.probe.return_value = False
        self.denied(); self.assertEqual(self.commands(), ['stop', 'start'])
        self.tx = read_json(self.path)
        self.cohort.core.host.probe.return_value = True
        self.denied()
        self.assertEqual(self.commands(), ['stop', 'start'])
        self.assertEqual(read_json(self.path)['publication_fence']['mode'], 'compensated')

    def test_worker_effects_or_changed_other_container_never_authorize_start(self):
        for fault in ('phase', 'drain', 'up_intents', 'other-id', 'other-process', 'other-config'):
            with self.subTest(fault=fault):
                self.reset()
                def change():
                    if fault == 'phase': self.tx['phase'] = 'starting'
                    elif fault in ('drain', 'up_intents'): self.tx[fault] = {}
                    elif fault == 'other-id': self.values['frontend']['Id'] = 'e' * 64
                    elif fault == 'other-process': self.values['frontend']['State']['Pid'] += 1
                    else: self.values['frontend']['Config']['Env'] = ['MODE=changed']
                self.after_stop = change
                self.denied(); self.assertEqual(self.commands(), ['stop'])

    def test_config_source_or_seal_drift_denies_start(self):
        for fault in ('api-config', 'frontend-source', 'target-seal', 'rollback-seal'):
            with self.subTest(fault=fault):
                self.reset()
                if fault == 'api-config':
                    self.after_stop = lambda: self.values['api']['Config'].update(Env=['MODE=changed'])
                elif fault == 'frontend-source':
                    self.values['frontend']['Mounts'][0]['Source'] = '/synthetic/wrong-release'
                else:
                    def seal(admission, rollback=False):
                        if rollback == (fault == 'rollback-seal'): raise Denied('cohort-frontend-tree-changed')
                    self.cohort.seal.side_effect = seal
                self.denied()
                self.assertEqual(self.commands(), [] if fault == 'rollback-seal' else ['stop'])

    def test_preexisting_other_runtime_drift_is_not_an_accepted_compensation_baseline(self):
        for service, field in (('jev-intelligence-worker', 'Env'), ('frontend', 'Env'),
                               ('jev-intelligence-worker', 'RestartPolicy')):
            with self.subTest(service=service, field=field):
                self.reset()
                if field == 'Env':
                    self.values[service]['Config']['Env'] = ['MODE=changed-before-rollback']
                else:
                    self.values[service]['HostConfig']['RestartPolicy'] = {'Name': 'no', 'MaximumRetryCount': 0}
                self.denied()
                self.assertEqual(self.commands(), ['stop'])
                self.assertNotIn('publication_fence_aborts', read_json(self.path))

    def test_new_process_must_be_stable_across_actual_probe_seam(self):
        for fault in ('pid', 'restart-count', 'api-config', 'other-process', 'target-seal-after-probe'):
            with self.subTest(fault=fault):
                self.reset()
                def probe(*args):
                    if fault == 'pid': self.values['api']['State']['Pid'] += 1
                    elif fault == 'restart-count': self.values['api']['RestartCount'] += 1
                    elif fault == 'api-config': self.values['api']['Config']['Env'] = ['MODE=changed']
                    elif fault == 'other-process': self.values['frontend']['State']['Pid'] += 1
                    else: self.cohort.seal.side_effect = Denied('cohort-frontend-tree-changed')
                    return True
                self.cohort.core.host.probe.side_effect = probe
                self.denied()
                self.assertEqual(self.commands(), ['stop', 'start'])
                self.assertEqual(read_json(self.path)['publication_fence']['mode'], 'restart-intent')
                self.assertNotIn('publication_fence_aborts', read_json(self.path))


    def test_new_fence_refuses_unready_worker_before_api_stop(self):
        for fault in ('missing', 'exited', 'signal', 'capability'):
            with self.subTest(fault=fault):
                self.reset(); self.race = False
                expected = 'worker-drain-bootstrap'
                if fault == 'missing':
                    del self.values[SERVICE]; del self.targets[SERVICE]
                    expected = 'cohort-worker-missing'
                elif fault == 'exited':
                    self.values[SERVICE]['State'].update(Running=False, Status='exited', Pid=0)
                    self.targets[SERVICE]['running'] = False
                elif fault == 'signal':
                    self.cohort.host.worker.signal_ready.return_value = False
                else:
                    expected = 'worker-drain-capability-missing'
                    self.cohort.capability.side_effect = Denied(expected)
                self.assertEqual(str(self.denied()), expected)
                self.assertTrue(self.values['api']['State']['Running'])
                self.assertEqual(self.commands(), [])
                saved = read_json(self.path)
                self.assertNotIn('publication_fence', saved)
                self.assertNotIn('drain', saved)
                self.assertEqual(saved['publication_fence_denials'][-1]['diagnostic']['host_code'], expected)
                if fault != 'capability': self.cohort.capability.assert_not_called()

    def test_new_fence_checks_worker_before_stopping_api(self):
        self.race = False
        order = []
        self.cohort.host.worker.signal_ready.side_effect = lambda value: order.append('signal-ready') or True
        self.cohort.capability.side_effect = lambda target: order.append('capability')
        def docker(*args):
            order.append(args[0])
            return self.docker(*args)
        self.cohort.core.host.docker.side_effect = docker
        self.prepare()
        self.assertEqual(order, ['signal-ready', 'capability', 'stop'])
        self.cohort.capability.assert_called_once_with(self.targets[SERVICE])
        self.assertEqual(read_json(self.path)['publication_fence']['mode'], 'stopped')

    def test_saved_drain_and_proven_starting_phase_do_not_rebootstrap_worker(self):
        for phase in ('restart-policy', 'signal', 'draining', 'starting'):
            with self.subTest(phase=phase):
                self.reset(); self.race = False
                self.tx['phase'] = phase
                worker = self.values[SERVICE]
                worker['State'].update(Running=False, Status='exited', Pid=0)
                self.targets[SERVICE]['running'] = False
                proof = {'container_id': worker['Id'], 'image_id': worker['Image'],
                    'started_at_sha256': digest(worker['State']['StartedAt']),
                    'restart_count': str(worker['RestartCount'])}
                if phase == 'starting':
                    self.tx['drain_proof'] = {**proof, 'drained': True, 'service': SERVICE}
                else:
                    self.tx['drain'] = proof
                self.cohort.host.worker.signal_ready.side_effect = AssertionError('unexpected bootstrap')
                self.cohort.capability.side_effect = AssertionError('unexpected capability')
                self.prepare()
                self.assertEqual(self.commands(), ['stop'])
                self.assertEqual(read_json(self.path)['publication_fence']['mode'], 'stopped')
                self.cohort.host.worker.signal_ready.assert_not_called()
                self.cohort.capability.assert_not_called()

    def test_compensation_attempt_limit_refuses_before_another_stop(self):
        self.tx['publication_fence_aborts'] = [{} for _ in range(100)]
        self.denied(); self.assertEqual(self.commands(), [])

    def test_changed_or_unproved_started_process_never_completes_compensation(self):
        for fault in ('id', 'image', 'old-start', 'zero-pid', 'oom', 'policy-restart'):
            with self.subTest(fault=fault):
                self.reset()
                def change():
                    value = self.values['api']
                    if fault == 'id': value['Id'] = 'd' * 64
                    elif fault == 'image': value['Image'] = policy.OLD_IMAGE
                    elif fault == 'old-start': value['State']['StartedAt'] = '2026-01-01T00:00:00Z'
                    elif fault == 'zero-pid': value['State']['Pid'] = 0
                    elif fault == 'oom': value['State']['OOMKilled'] = True
                    else: value['RestartCount'] = 1
                self.after_start = change
                self.denied(); self.tx = read_json(self.path); self.denied()
                self.assertEqual(self.commands(), ['stop', 'start'])
                self.assertEqual(read_json(self.path)['publication_fence']['mode'], 'restart-intent')

    def test_missing_or_mismatched_forward_receipt_denies_compensation(self):
        for fault in ('missing', 'outcome', 'binding', 'container', 'runtime', 'source', 'snapshot'):
            with self.subTest(fault=fault):
                self.reset(); receipt = read_json(self.receipt_path)
                if fault == 'missing': self.receipt_path.unlink()
                else:
                    if fault == 'outcome': receipt['outcome'] = 'rolled-back'
                    elif fault == 'binding': receipt['sha'] = 'a' * 40
                    elif fault == 'container': receipt['target_container_ids']['api'] = 'a' * 64
                    elif fault == 'runtime': receipt['runtime_sha256']['api'] = 'sha256:' + 'e' * 64
                    elif fault == 'source': receipt['active_sources'] = {}
                    else: receipt['snapshot_sha256'] = 'sha256:' + 'e' * 64
                    atomic(self.receipt_path, receipt)
                self.denied(); self.assertEqual(self.commands(), ['stop'])

    def test_post_stop_census_failure_resumes_the_same_persisted_fence(self):
        for payload in (0, 1):
            with self.subTest(payload=payload):
                self.reset()
                self.race = bool(payload)
                peers = copy.deepcopy({s: v for s, v in self.values.items() if s != 'api'})
                self.census_fault = Denied('database-evidence')
                self.assertIs(self.denied(), self.census_fault)
                before = read_json(self.path)
                fence = copy.deepcopy(before['publication_fence'])
                self.assertEqual(fence['mode'], 'stop-intent')
                self.assertEqual(self.commands(), ['stop'])
                self.assertFalse(self.values['api']['State']['Running'])
                self.assertNotIn('publication_fence_aborts', before)

                # An explicit later invocation reloads the durable intent; only
                # census availability changes, not the API identity or fence.
                self.tx = read_json(self.path)
                self.census_fault = None
                failed_snapshots = self.snapshots
                if payload:
                    error = self.denied()
                    self.assertEqual(error.publication_diagnostic['kind'], 'publication-rollback-compensated')
                else:
                    self.prepare()
                after = read_json(self.path)
                resumed = after['publication_fence']
                self.assertGreaterEqual(self.snapshots - failed_snapshots, 2)
                self.assertEqual(self.commands(), ['stop', 'start'] if payload else ['stop'])
                self.assertEqual(resumed['mode'], 'compensated' if payload else 'stopped')
                for name, value in fence.items():
                    if name != 'mode':
                        self.assertEqual(resumed[name], value)
                self.assertEqual(after['publication_fence_denials'][0], before['publication_fence_denials'][0])
                if payload:
                    self.assertEqual(resumed['rejected_census']['payloads'], 1)
                    self.assertEqual(after['publication_fence_aborts'], [resumed])
                else:
                    self.assertNotIn('publication_fence_aborts', after)
                self.assertEqual(self.values['api']['State']['Running'], bool(payload))
                self.assertEqual(after['direction'], 'rollback')
                self.assertEqual(after['phase'], 'restart-policy')
                self.assertIsNone(after['outcome'])
                for field in ('drain', 'drain_proof', 'signal_attempts', 'up_intents', 'created_ids', 'finished_at_ns'):
                    self.assertNotIn(field, after)
                self.assertEqual(peers, {s: v for s, v in self.values.items() if s != 'api'})
                self.cohort.core.host.command.assert_not_called()

    def test_uncertain_stop_or_census_never_authorizes_start(self):
        for fault in ('137', 'oom', 'restart', 'unknown-census', 'sessions', 'prepared', 'hidden-counts'):
            with self.subTest(fault=fault):
                self.reset()
                def change():
                    if fault == '137': self.values['api']['State']['ExitCode'] = 137
                    elif fault == 'oom': self.values['api']['State']['OOMKilled'] = True
                    elif fault == 'restart': self.values['api']['RestartCount'] += 1
                    elif fault == 'unknown-census': self.census_fault = Denied('database-evidence')
                    elif fault == 'sessions': self.census_changes['api_sessions'] = 1
                    elif fault == 'prepared': self.census_changes['prepared_transactions'] = 1
                    else: self.census_changes['complete_visibility'] = False
                self.after_stop = change
                self.denied(); self.assertEqual(self.commands(), ['stop'])
