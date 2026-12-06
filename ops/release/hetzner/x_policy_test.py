"""Portable X artifact, wire and runtime policy checks using only synthetic files."""
import copy
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from archive import _inspect_archive
from contract import Denied, parse
from frontend_authority_test import FakeGitHub, artifact
import operator_x
from x_archive import unpack
from x_host import XHost, SERVICE
from x_test_support import image_bundle, runtime_value, SHA, RUN, ATTEMPT, NETWORK, NETWORK_MODEL


class XPolicy(unittest.TestCase):
    def test_full_ci_zip_and_x_image_without_weakening_backend_prisma(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path, image, checksum = image_bundle(root)
            tar = root / 'output.tar'
            result = unpack(path, checksum, image, SHA, RUN, ATTEMPT, tar)
            self.assertEqual(result['image_graph']['root_digest'], image)
            self.assertEqual(len(result['source_files']), 5)
            with self.assertRaisesRegex(Denied, 'migration-layout'):
                _inspect_archive(tar, result['tar_sha256'], image, SHA, RUN, '/app/prisma/migrations')
            tar.write_bytes(b'changed custody')
            with self.assertRaisesRegex(Denied, 'x-tar-custody'):
                unpack(path, checksum, image, SHA, RUN, ATTEMPT, tar)

    def test_bad_artifact_image_sdk_source_attempt_guard_and_paths_deny(self):
        cases = [({'bad_tar': True}, 'x-tar-digest'), ({'missing': True}, 'x-image-modules'),
                 ({'bad_guard': True}, 'x-image-guard'), ({'extra': '../outside'}, 'x-artifact-members'),
                 ({'layer_path': '../escape'}, 'archive-path'),
                 ({'labels': {'social-monitor.x-sdk': 'Scweet=other'}}, 'x-image-labels'),
                 ({'labels': {'social-monitor.ci-run-attempt': '3'}}, 'x-image-labels'),
                 ({'labels': {'org.opencontainers.image.revision': 'f' * 40}}, 'image-labels'),
                 ({'labels': {'social-monitor.ci-run-id': '999'}}, 'image-labels'),
                 ({'config_change': {'User': '0:0'}}, 'x-image-runtime'),
                 ({'architecture': 'arm64'}, 'oci-platform')]
        for options, reason in cases:
            with self.subTest(options=options), tempfile.TemporaryDirectory() as directory:
                root = Path(directory); path, image, checksum = image_bundle(root, **options)
                with self.assertRaisesRegex(Denied, reason):
                    unpack(path, checksum, image, SHA, RUN, ATTEMPT, root / 'output.tar')
                self.assertFalse((root / 'output.tar').exists())
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory); path, image, _ = image_bundle(root)
            with self.assertRaisesRegex(Denied, 'x-artifact-digest'):
                unpack(path, 'sha256:' + '0' * 64, image, SHA, RUN, ATTEMPT, root / 'output.tar')

    def test_closed_wire_and_app_cohort_stays_x_non_target(self):
        from cohort_compose import BACKEND
        from backend_host import TARGETS
        self.assertNotIn(SERVICE, BACKEND); self.assertNotIn(SERVICE, TARGETS)
        self.assertEqual(parse(f'x-session-refresh {SHA} {RUN} fixture_handle 456')[1][-1], '456')
        for tail in ('fixture;id 456', 'fixture --shell', 'fixture 456\n', 'fixture 456 extra',
                     'unknown/handle 456', '@fixture 456'):
            with self.subTest(tail=tail), self.assertRaises(Denied):
                parse(f'x-session-refresh {SHA} {RUN} ' + tail)
        for verb in ('x-exec', 'x-reset', 'x-grant', 'x-allow', 'x-replay'):
            with self.assertRaises(Denied): parse(verb)

    def test_runtime_roles_env_digest_and_mount_permissions_stay_bound(self):
        value = runtime_value(Path('/trusted/compose'))
        expected = XHost.policy(value, NETWORK_MODEL, {NETWORK['Name']: NETWORK})
        candidate = copy.deepcopy(value)
        candidate['Image'] = candidate['Config']['Image'] = 'sha256:' + 'f' * 64
        candidate['Config']['Labels']['org.opencontainers.image.revision'] = SHA
        self.assertEqual(XHost.policy(candidate, NETWORK_MODEL, {NETWORK['Name']: NETWORK}), expected)
        candidate['Config']['Env'].append('UNEXPECTED=public')
        self.assertNotEqual(XHost.policy(candidate, NETWORK_MODEL, {NETWORK['Name']: NETWORK}), expected)
        for mutate in (lambda v: v['Config'].update(User='0:0'),
                       lambda v: v['Mounts'][0].update(RW=not v['Mounts'][0]['RW']),
                       lambda v: v['Mounts'].append(copy.deepcopy(v['Mounts'][0]))):
            altered = copy.deepcopy(value); mutate(altered)
            with self.assertRaises(Denied): XHost.policy(altered, NETWORK_MODEL, {NETWORK['Name']: NETWORK})

    def test_independent_ci_custody_and_race_rejection(self):
        row = artifact(); row['name'] = 'x-collector-image-123-2'
        binding = {'sha': SHA, 'ci_run_id': RUN, 'ci_run_attempt': ATTEMPT,
                   'archive_sha256': row['digest'], 'archive_bytes': str(row['size_in_bytes']),
                   'image_id': 'sha256:' + 'f' * 64}
        config = type('Config', (), {'recheck': lambda self: None})()
        with patch('operator_x.GitHub', return_value=FakeGitHub(row)):
            self.assertEqual(operator_x.authority(config, None, binding)['policy'], 'x-component-ci-v1')
        for key, value in (('ci_run_attempt', '3'), ('archive_bytes', '99'),
                           ('archive_sha256', 'sha256:' + '0' * 64)):
            with patch('operator_x.GitHub', return_value=FakeGitHub(row)), self.assertRaises(Denied):
                operator_x.authority(config, None, {**binding, key: value})
        fake = FakeGitHub(row); fake.main = lambda: 'f' * 40
        with patch('operator_x.GitHub', return_value=fake), self.assertRaisesRegex(Denied, 'x-not-current-main'):
            operator_x.authority(config, None, binding)

    def test_network_pin_preserves_static_options_and_ignores_only_dynamic_identity(self):
        value = runtime_value(Path('/trusted/compose'))
        records = {NETWORK['Name']: copy.deepcopy(NETWORK)}
        expected = XHost.policy(value, NETWORK_MODEL, records)
        endpoint = value['NetworkSettings']['Networks'][NETWORK['Name']]
        endpoint.update(EndpointID='another', IPAddress='192.0.2.99', DNSNames=['ephemeral'])
        records[NETWORK['Name']].update(Containers={'unrelated': {}}, Created='another time')
        self.assertEqual(XHost.policy(value, NETWORK_MODEL, records), expected)
        records[NETWORK['Name']]['Options']['com.docker.network.bridge.enable_icc'] = 'false'
        self.assertNotEqual(XHost.policy(value, NETWORK_MODEL, records), expected)
        records[NETWORK['Name']] = copy.deepcopy(NETWORK)
        endpoint['IPAMConfig'] = {'IPv4Address': '192.0.2.10'}
        self.assertNotEqual(XHost.policy(value, NETWORK_MODEL, records), expected)
        endpoint['NetworkID'] = '2' * 64
        with self.assertRaisesRegex(Denied, 'x-network-identity'):
            XHost.policy(value, NETWORK_MODEL, records)
        endpoint['NetworkID'] = NETWORK['Id']
        value['NetworkSettings']['Networks']['unexpected'] = copy.deepcopy(endpoint)
        with self.assertRaisesRegex(Denied, 'x-network-attachment'):
            XHost.policy(value, NETWORK_MODEL, records)

    def test_app_only_paths_do_not_import_x_and_wrapper_exposes_only_finite_evidence(self):
        import builtins
        import importlib
        import operator_adapter
        from controller import Controller
        original = builtins.__import__
        def without_x(name, *args, **kwargs):
            if name.startswith('x_') or name == 'operator_x': raise ImportError('X intentionally absent')
            return original(name, *args, **kwargs)
        with tempfile.TemporaryDirectory() as directory, patch('builtins.__import__', side_effect=without_x):
            importlib.reload(operator_adapter)
            Controller({'state': directory, 'inbox': directory}, None).exclusive('cohort-' + SHA + '-' + RUN)
        self.assertNotIn('operator_x', operator_adapter.MODULES)
        wrapper = Path(__file__).with_name('operator-adapter').read_text()
        verbs = wrapper.split('case "$1" in\n  ', 1)[1].split(') ;;', 1)[0].strip().split('|')
        self.assertEqual(set(verbs), set(operator_adapter.REQUESTS))
        with self.assertRaises(Denied): operator_adapter.request('x-exec', b'{}')

    def test_refresh_adapter_constructs_only_the_fixed_foreground_guard_chain(self):
        class Child:
            def __enter__(self): return self
            def __exit__(self, *args): pass
            stdout = io.BytesIO(b'{"result":"updated"}')
            def wait(self): return 0
        with patch('x_host.subprocess.Popen', return_value=Child()) as execute:
            self.assertEqual(XHost(None, None).refresh({'id': 'c' * 64}, 'fixture_handle'), 'updated')
        self.assertEqual(execute.call_args.args[0], ['/opt/social-monitor-release-python/bin/python3', '-I', '-B',
            '/opt/social-monitor-release/x-launch-guard.py', 'run', '/usr/bin/docker', 'exec',
            '--user', '1000:1000', '--workdir', '/app/apps/x-collector', 'c' * 64,
            'python', '/usr/local/lib/social-monitor/x-launch-guard.py', 'container-exec',
            'python', '-m', 'x_collector.session_refresh', '--username', 'fixture_handle'])
        with patch('x_host.subprocess.Popen') as execute, self.assertRaises(Denied):
            XHost(None, None).refresh({'id': 'c' * 64}, 'fixture;id')
        execute.assert_not_called()

    def test_malformed_terminal_records_do_not_release_the_effect_fence(self):
        from contract import atomic, digest
        from controller import Controller
        from x_controller import transaction_closed, refresh_closed
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory); root = state / 'x'
            for name in ('transactions', 'admissions', 'receipts', 'refresh'):
                (root / name).mkdir(parents=True)
            key = SHA + '-' + RUN
            admission = {'sha': SHA, 'ci_run_id': RUN, 'ci_run_attempt': ATTEMPT,
                'image_id': 'sha256:' + 'a' * 64, 'previous_image_id': 'sha256:' + 'b' * 64,
                'archive_sha256': 'sha256:' + 'c' * 64}
            tx = {'phase': 'finished', 'outcome': 'activated', 'direction': 'activate',
                  'admission': admission, 'created_id': 'd' * 64, 'started_at_ns': 123456789}
            receipt = {'schema': 'social-monitor-x-release-receipt-v1', **admission,
                'admission_sha256': digest(admission), 'outcome': 'activated', 'scope': [SERVICE],
                'container_id': 'd' * 64, 'started_at_ns': 123456789, 'active_image_id': admission['image_id']}
            tx_path, refresh_path = root / 'transactions' / (key + '.json'), root / 'refresh' / (key + '-456.json')
            atomic(root / 'admissions' / (key + '.json'), admission)
            atomic(root / 'receipts' / (key + '.json'), receipt)
            atomic(tx_path, tx)
            valid = {'schema': 'social-monitor-x-session-refresh-receipt-v1',
                'admission_sha256': digest(admission), 'container_id': 'd' * 64,
                'username': 'fixture_handle', 'intent': '456', 'phase': 'finished', 'result': 'updated'}
            atomic(refresh_path, valid)
            self.assertTrue(transaction_closed(tx_path)); self.assertTrue(refresh_closed(refresh_path))
            core = Controller({'state': str(state), 'inbox': str(state / 'inbox')}, None)
            core.exclusive('cohort-' + 'f' * 40 + '-999')  # Historical closure needs no live host.
            for change in ({'created_id': None}, {'started_at_ns': None}, {'started_at_ns': True},
                           {'admission': {**admission, 'sha': 'e' * 40}}):
                atomic(tx_path, {**tx, **change})
                with self.assertRaisesRegex(Denied, 'unfinished-x-release'):
                    core.exclusive('cohort-' + 'f' * 40 + '-999')
            atomic(tx_path, tx)
            for change in ({'admission_sha256': None}, {'container_id': None}, {'username': None},
                           {'intent': '457'}, {'container_id': 'e' * 64}):
                atomic(refresh_path, {**valid, **change})
                with self.assertRaisesRegex(Denied, 'x-refresh-unknown'):
                    core.exclusive('cohort-' + 'f' * 40 + '-999')

    def test_same_image_create_forces_recreation_instead_of_compose_reuse(self):
        from x_test_support import DockerModel, OLD, OLD_ID
        from contract import atomic
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory); docker = DockerModel(root, {})
            override = root / 'override.json'
            atomic(override, {'services': {SERVICE: {'image': OLD}}})
            docker.command(['fixture-compose', str(override), 'up', '--no-start', '--no-deps', '--no-build', '--pull', 'never', SERVICE])
            self.assertEqual(docker.value['Id'], OLD_ID)
            docker.c['baseline_model_sha256'] = docker.compose_fingerprint()
            with patch('x_host.load_x_config', return_value=({}, 'sha256:' + '0' * 64)), \
                    patch('x_host.XModelHost', return_value=docker):
                host = XHost(docker, root)
                host.create(OLD, override, host.compose_fingerprint())
            self.assertNotEqual(docker.value['Id'], OLD_ID)
            self.assertIn('--force-recreate', docker.commands[-1])

    def test_empty_explicit_env_list_disables_implicit_dotenv_and_caller_environment(self):
        import subprocess
        from x_host import XModelHost
        config = {'project': 'platform-social-monitor', 'project_directory': '/qualified/x',
                  'compose_files': ['/qualified/x/compose.yml'], 'env_files': []}
        host = XModelHost(config)
        with patch('host.subprocess.run', return_value=subprocess.CompletedProcess([], 0, b'{}')) as execute:
            host.command(host.compose() + ['config', '--hash', SERVICE])
        self.assertEqual(execute.call_args.kwargs['env']['COMPOSE_DISABLE_ENV_FILE'], '1')
        self.assertEqual(execute.call_args.kwargs['cwd'], '/qualified/x')
        self.assertNotIn('PWD', execute.call_args.kwargs['env'])
        self.assertNotIn('PIPELINE_IMAGE', execute.call_args.kwargs['env'])
        self.assertNotIn('--env-file', execute.call_args.args[0])


if __name__ == '__main__': unittest.main()
