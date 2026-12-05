"""Offline transport contracts only; these fixtures do not qualify real images."""
import copy
from datetime import datetime, timezone, timedelta
import hashlib
import json
from pathlib import Path
import time
import unittest
from unittest.mock import patch

from contract import Denied, canonical
import test_image_worker_qualification as q
from image_test_profile import TEST_POSTGRES_PASSWORD, worker_environment


def inputs():
    nonce = '1' * 24
    return {'docker_host': 'unix:///run/docker.sock', 'daemon_id': 'TEST-native-daemon',
        'nonce': nonce, 'system_id': '1234567890123456789',
        'network': {'id': '2' * 64, 'name': 'sm-image-TEST-' + nonce + '-network'},
        'postgres': {'id': '3' * 64, 'name': 'sm-image-TEST-' + nonce + '-postgres', 'image_id': 'sha256:' + '4' * 64},
        'old': {'sha': '5' * 40, 'ci_run_id': '123', 'image_id': 'sha256:' + '6' * 64},
        'target': {'sha': '7' * 40, 'ci_run_id': '124', 'image_id': 'sha256:' + '8' * 64},
        'workers': [{'stage': stage, 'id': str(i) * 64, 'name': 'sm-image-TEST-' + nonce + '-worker-' + stage}
                    for i, stage in zip((9, 0, 1), q.STAGES)],
        'environment': worker_environment(), 'test_code': {'source_sha': 'a' * 40,
            'files': {name: 'sha256:' + hashlib.sha256((Path(q.__file__).parent / name).read_bytes()).hexdigest()
                      for name in q.HELPERS}}}


def labels(data, role):
    return {'io.social-monitor.ci-runtime': data['nonce'], 'io.social-monitor.ci-runtime.role': role,
        'org.opencontainers.image.revision': data['target']['sha'], 'social-monitor.ci-run-id': data['target']['ci_run_id']}


class DockerFixture:
    def __init__(self, data):
        self.data, self.calls = data, []
        self.work, self.pool_left, self.missing_marker, self.cleanup_failed = False, False, False, False
        self.unsafe_role, self.password_changed = False, False
        self.images, self.containers, self.markers = {}, {}, {}
        self.network = {'Id': data['network']['id'], 'Name': data['network']['name'],
            'Internal': True, 'Driver': 'bridge', 'Labels': labels(data, 'network')}
        for side in ('old', 'target'):
            image = data[side]
            image_labels = {'org.opencontainers.image.revision': image['sha']}
            if image.get('provenance') == 'hetzner-local':
                image_labels.update({'org.social-monitor.tree': image['source_tree'],
                                     'org.social-monitor.build-origin': 'hetzner-local'})
            else:
                image_labels['social-monitor.ci-run-id'] = image['ci_run_id']
            self.images[image['image_id']] = {'Id': image['image_id'], 'Os': 'linux', 'Architecture': 'amd64',
                'Config': {'Env': ['PATH=/usr/local/bin:/usr/bin:/bin', 'IMAGE_DEFAULT=preserved'],
                    'Labels': image_labels,
                    'Entrypoint': ['docker-entrypoint.sh'], 'Cmd': ['sh', '-c', 'exec node packaged-worker.js'],
                    'WorkingDir': '/app', 'User': '', 'Volumes': {}}}
        for item in [data['postgres'], *data['workers']]:
            stage = item.get('stage')
            image = data['target' if stage == 'new' else 'old']['image_id'] if stage else item['image_id']
            config = copy.deepcopy(self.images[image]['Config']) if stage else {}
            config.update(Image=image, Labels=labels(data, 'full' if stage else 'postgres'))
            if stage:
                config['Labels'].update({'com.docker.compose.project': 'sm-image-TEST-' + data['nonce'],
                                         'com.docker.compose.service': q.SERVICE})
                config['Env'] = [key + '=' + value for key, value in {
                    **q.environment(config['Env']), **data['environment']}.items()]
            self.containers[item['id']] = {'Id': item['id'], 'Name': '/' + item['name'], 'Image': image,
                'Config': config, 'RestartCount': 0, 'Mounts': [],
                'HostConfig': {'NetworkMode': data['network']['name'], 'Privileged': False,
                    'PublishAllPorts': False, 'PortBindings': {}, 'CapAdd': [], 'Devices': [], 'Binds': [],
                    'PidMode': '', 'IpcMode': 'private', 'RestartPolicy': dict(q.NO_RESTART)},
                'NetworkSettings': {'Ports': {}, 'Networks': {data['network']['name']: {'NetworkID': data['network']['id']}}},
                'State': {'Status': 'created' if stage else 'running', 'Running': not bool(stage), 'Restarting': False,
                    'Pid': 0 if stage else 500, 'OOMKilled': False, 'ExitCode': 0,
                    'StartedAt': '2026-12-04T10:00:00Z', 'FinishedAt': '0001-01-01T00:00:00Z'}}

    def run(self, argv, **kwargs):
        assert argv[:3] == ['/usr/bin/docker', '--host', self.data['docker_host']]
        args = argv[3:]; self.calls.append(args)
        if args == ['info', '--format', '{{json .}}']:
            return canonical({'ID': self.data['daemon_id'], 'OSType': 'linux', 'Architecture': 'amd64',
                'DriverStatus': [['driver-type', 'io.containerd.snapshotter.v1']]})
        if args[:2] == ['network', 'inspect']:
            return canonical([self.network])
        if args[:2] == ['container', 'inspect'] or args[0] == 'inspect':
            return canonical([self.containers[args[-1]]])
        if args[:2] == ['image', 'inspect']:
            image = self.images[args[-1]]
            return canonical(image['Config']['Labels'] if '--format' in args else [image])
        if args[:3] == ['exec', '-i', self.data['postgres']['id']]:
            sql = kwargs['data'].decode()
            if sql == q.ROLE_SQL:
                return canonical({'login': True, 'super': self.unsafe_role, 'bypass': False, 'createdb': False,
                    'createrole': False, 'replication': False, 'inherit': True, 'system': True})
            if sql == q.EMPTY_WORK_SQL:
                return canonical({name: int(self.work and name == 'reader_value_assessments') for name in q.WORK_TABLES})
            if sql == q.POOL_SQL:
                running = any(self.containers[w['id']]['State']['Running'] for w in self.data['workers'])
                return b'1' if running or self.pool_left and self.markers else b'0'
            if sql == 'SELECT system_identifier::text FROM pg_control_system();':
                return self.data['system_id'].encode()
            if sql == f"ALTER ROLE e2e_system PASSWORD '{TEST_POSTGRES_PASSWORD}';":
                self.password_changed = True
                return b''
            raise AssertionError('unexpected TEST SQL')
        if args[0] == 'start':
            self.containers[args[1]]['State'].update(Running=True, Status='running', Pid=1234)
            return args[1].encode()
        if args[0] == 'logs':
            if '--tail' in args and args[args.index('--tail') + 1] == '0':
                return b''
            text = ('reader value scoring tick discovered=0 retained=0 dispatched=0 assessed=0 failed=0 '
                    'retries=0 unknownUsage=0 health=ok\nreader value cleanup completed health=ok\n')
            if args[-1] == self.data['workers'][1]['id']:
                text += ('preliminary publication cleanup failed code=TEST\n' if self.cleanup_failed else
                         'preliminary publication cleanup completed scanned=0 erased=0\n')
            if args[-1] in self.markers and not self.missing_marker:
                text += json.dumps(self.markers[args[-1]]) + '\n'
            return text.encode()
        worker_ids = {worker['id'] for worker in self.data['workers']}
        if args[0] == 'exec' and args[1] in worker_ids and args[2:] == ['/bin/cat', '/proc/1/status']:
            return (b'Name:\tMainThread\nPid:\t1\nTgid:\t1\n'
                    b'Uid:\t1000\t1000\t1000\t1000\nGid:\t1000\t1000\t1000\t1000\nNoNewPrivs:\t1\n')
        if args[:3] == ['exec', '--user', '1000:1000'] and args[3] in worker_ids:
            assert args[4:7] == ['/usr/bin/env', '-i', 'PATH=/usr/local/bin:/usr/bin:/bin']
            if args[7:9] == ['/bin/sh', '-c'] and len(args) == 10:
                assert args[9].startswith('test "$(readlink /proc/1/exe)" = /usr/local/bin/node && ')
                assert all(marker in args[9] for marker in ('social-monitor-worker-modules-drained-v1',
                    'worker-shutdown-marker', 'WorkerShutdownMarker'))
                return b''
            if args[7:] == ['sha256sum', '/app/node_modules/@nestjs/core/nest-application-context.js']:
                return b'2e4f6131799125e3098bbdab8701b7380123ea2841799ebe932f190c21cb9d11  /app/node_modules/@nestjs/core/nest-application-context.js\n'
        if args[0] == 'update':
            assert args[1] == '--restart=no'
            return args[-1].encode()
        if args[:3] == ['kill', '--signal', 'SIGTERM']:
            self.containers[args[3]]['State'].update(Running=False, Status='exited', ExitCode=143,
                FinishedAt=(datetime.now(timezone.utc) + timedelta(milliseconds=50)).isoformat())
            self.markers[args[3]] = {'marker': 'social-monitor-worker-modules-drained-v1',
                'signal': 'SIGTERM', 'pid': 1, 'completed_at_ms': int(time.time() * 1000)}
            return args[3].encode()
        raise AssertionError(args)


class ImageWorkerContracts(unittest.TestCase):
    def run_fixture(self, fixture):
        # Native mode reads the real host PID's signal mask. This unit transport has no processes.
        with patch.object(q.WorkerHost, 'signal_ready', return_value=True):
            return q.qualify(q.TestRuntime(fixture.data, fixture))

    def test_local_old_image_requires_exact_origin_and_no_ci_claim(self):
        data = inputs()
        old = data['old']
        old.pop('ci_run_id')
        old.update(provenance='hetzner-local', source_tree='b' * 40)
        fixture = DockerFixture(data)
        q.request(data)
        self.assertEqual(self.run_fixture(fixture)['outcome'], 'observed')
        for key, value in (('org.social-monitor.tree', 'c' * 40),
                           ('org.social-monitor.build-origin', 'github'),
                           ('social-monitor.ci-run-id', '123')):
            broken = DockerFixture(copy.deepcopy(data))
            broken.images[old['image_id']]['Config']['Labels'][key] = value
            with self.subTest(key=key), self.assertRaises(Denied):
                self.run_fixture(broken)

    def test_actual_observer_sequence_requires_three_independent_packaged_lifecycles(self):
        fixture = DockerFixture(inputs())
        result = self.run_fixture(fixture)
        self.assertEqual([w['stage'] for w in result['workers']], list(q.STAGES))
        self.assertEqual(result['outcome'], 'observed')
        self.assertEqual([w['preliminary_empty_cleanup'] for w in result['workers']], [False, True, False])
        for worker in result['workers']:
            self.assertTrue(worker['sessions_absent_after_exit'])
            self.assertNotIn('pool_closed', worker)
            self.assertEqual(worker['observed_pool_max'], 1)
        self.assertTrue(fixture.password_changed)
        self.assertEqual(sum(call[0] == 'exec' and call[2:] == ['/bin/cat', '/proc/1/status']
                             for call in fixture.calls), 6)
        self.assertEqual(sum(call[:3] == ['exec', '--user', '1000:1000'] for call in fixture.calls), 6)
        self.assertEqual([call[-1] for call in fixture.calls if call[0] == 'start'],
                         [w['id'] for w in fixture.data['workers']])
        self.assertEqual(sum(call[:3] == ['kill', '--signal', 'SIGTERM'] for call in fixture.calls), 3)
        self.assertFalse(any(call[0] in ('create', 'rm', 'pull', 'build', 'compose') for call in fixture.calls))

    def test_foreign_or_modified_composition_fails_before_any_start(self):
        for mutate in (
            lambda v: v['Config']['Env'].append('HTTP_PROXY=http://example.invalid:8080'),
            lambda v: v['Config']['Env'].append('IMAGE_DEFAULT=changed'),
            lambda v: v['Config'].update(Cmd=['node', '/replacement.js']),
            lambda v: v['Config']['Labels'].update({'io.social-monitor.ci-runtime': 'foreign'}),
            lambda v: v['HostConfig'].update(Privileged=True),
            lambda v: v['NetworkSettings']['Networks'].update(other={'NetworkID': 'f' * 64}),
            lambda v: v['Mounts'].append({'Source': '/current/dist', 'Destination': '/app/dist'})):
            fixture = DockerFixture(inputs()); mutate(fixture.containers[fixture.data['workers'][0]['id']])
            with self.subTest(mutate=mutate), self.assertRaises(Denied):
                self.run_fixture(fixture)
            self.assertFalse(any(call[0] == 'start' for call in fixture.calls))

    def test_global_work_including_assessment_pins_is_refused_before_start(self):
        fixture = DockerFixture(inputs()); fixture.work = True
        with self.assertRaisesRegex(Denied, 'worker-test-work-present'):
            self.run_fixture(fixture)
        self.assertFalse(any(call[0] == 'start' for call in fixture.calls))
        self.assertIn('reader_value_assessments', q.EMPTY_WORK_SQL)
        self.assertNotIn('WHERE', q.EMPTY_WORK_SQL)

    def test_nonisolated_network_or_widened_role_refuses_password_change_and_start(self):
        for mutate in (lambda f: setattr(f, 'unsafe_role', True),
                       lambda f: f.network.update(Internal=False)):
            fixture = DockerFixture(inputs()); mutate(fixture)
            with self.subTest(mutate=mutate), self.assertRaises(Denied):
                self.run_fixture(fixture)
            self.assertFalse(any(call[0] == 'start' for call in fixture.calls))
            # The fixed ALTER follows both assertions; it is not an initializer fallback.
            self.assertFalse(fixture.password_changed)

    def test_markerless_stop_or_failed_new_cleanup_never_returns_receipt(self):
        for flag, reason in (('missing_marker', 'worker-drain-marker'), ('cleanup_failed', 'worker-test-loop-failed')):
            fixture = DockerFixture(inputs()); setattr(fixture, flag, True)
            with self.subTest(flag=flag), self.assertRaisesRegex(Denied, reason):
                self.run_fixture(fixture)

    def test_sessions_remaining_after_exit_fail_observation(self):
        fixture = DockerFixture(inputs()); fixture.pool_left = True
        def one_observation(check, _seconds):
            if not check():
                raise Denied('worker-test-observation-timeout')
        with patch.object(q, 'wait', side_effect=one_observation), self.assertRaisesRegex(Denied, 'observation-timeout'):
            self.run_fixture(fixture)

    def test_replaced_helper_and_unknown_inputs_fail_without_native_calls(self):
        data = inputs(); data['test_code']['files'][q.HELPERS[0]] = 'sha256:' + '0' * 64
        fixture = DockerFixture(data)
        with self.assertRaisesRegex(Denied, 'worker-test-source'):
            self.run_fixture(fixture)
        self.assertEqual(fixture.calls, [])
        for mutate in (lambda v: v.update(command=['rm', '-rf', '/']),
                       lambda v: v['workers'][2].update(id=v['workers'][0]['id']),
                       lambda v: v.update(docker_host='tcp://example.invalid:2375'),
                       lambda v: v['test_code']['files'].pop(q.HELPERS[-1])):
            data = inputs(); mutate(data)
            with self.subTest(mutate=mutate), self.assertRaises(Denied):
                q.request(data)


if __name__ == '__main__':
    unittest.main()
