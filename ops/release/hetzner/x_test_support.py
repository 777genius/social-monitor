"""Synthetic OCI/ZIP and Docker model. Never contacts Docker or a provider."""
import copy
from datetime import datetime, timezone
import hashlib
import io
import json
import os
from pathlib import Path
import tarfile
import zipfile
from contract import digest
from x_archive import SDK, GUARD, MODULES, ROOT, guard_source
from x_host import CONTAINER, SERVICE, MOUNTS

def check(ok, reason):
    assert ok, reason


SHA, RUN, ATTEMPT = 'a' * 40, '123', '2'
OLD = 'sha256:' + 'b' * 64
OLD_ID, NEW_ID = 'c' * 64, 'd' * 64
CONFIG_HASH = 'e' * 64
NETWORK = {'Name': 'fixture-project', 'Id': '1' * 64, 'Driver': 'bridge', 'Scope': 'local',
           'Internal': False, 'Attachable': False, 'Ingress': False, 'EnableIPv6': False,
           'IPAM': {'Driver': 'default', 'Options': None, 'Config': [{'Subnet': '192.0.2.0/24'}]},
           'Options': {}, 'Labels': {}}
NETWORK_MODEL = {'services': {SERVICE: {'networks': {'project': {}}}},
                 'networks': {'project': {'name': NETWORK['Name'], 'external': True}}}


def checksum(data):
    return 'sha256:' + hashlib.sha256(data).hexdigest()


def image_bundle(root, *, labels=None, config_change=None, missing=False, bad_guard=False, bad_tar=False,
                 extra=None, layer_path=None, architecture='amd64', attempt=ATTEMPT):
    def add(tar, name, data):
        item = tarfile.TarInfo(name); item.size = len(data)
        tar.addfile(item, io.BytesIO(data))
    layer = io.BytesIO()
    with tarfile.open(fileobj=layer, mode='w') as tar:
        for module in MODULES:
            if not missing or module != 'session_refresh':
                add(tar, ROOT + module + '.py', b'# synthetic fixture\n')
        add(tar, GUARD.lstrip('/'), b'bad' if bad_guard else guard_source().read_bytes())
        if layer_path:
            add(tar, layer_path, b'invalid')
    raw_layer = layer.getvalue()
    settings = {'User': '1000:1000', 'WorkingDir': '/app/apps/x-collector',
                'Entrypoint': ['python', GUARD, 'container-exec'], 'Cmd': ['python', '-m', 'x_collector'],
                'Labels': {'org.opencontainers.image.revision': SHA, 'social-monitor.ci-run-id': RUN,
                           'social-monitor.ci-run-attempt': attempt, 'social-monitor.component': 'x-collector',
                           'social-monitor.x-sdk': SDK, **(labels or {})}}
    settings.update(config_change or {})
    config = {'os': 'linux', 'architecture': architecture, 'config': settings,
              'rootfs': {'diff_ids': [checksum(raw_layer)]}}
    raw_config = json.dumps(config).encode()
    def descriptor(data, media):
        return {'mediaType': 'application/vnd.oci.image.' + media, 'size': len(data), 'digest': checksum(data)}
    config_desc = descriptor(raw_config, 'config.v1+json')
    layer_desc = descriptor(raw_layer, 'layer.v1.tar')
    raw_manifest = json.dumps({'schemaVersion': 2, 'mediaType': 'application/vnd.oci.image.manifest.v1+json',
                               'config': config_desc, 'layers': [layer_desc]}).encode()
    desc = descriptor(raw_manifest, 'manifest.v1+json')
    archive = io.BytesIO()
    with tarfile.open(fileobj=archive, mode='w') as tar:
        for data in (raw_config, raw_layer, raw_manifest):
            add(tar, 'blobs/sha256/' + checksum(data)[7:], data)
        add(tar, 'oci-layout', b'{"imageLayoutVersion":"1.0.0"}')
        add(tar, 'index.json', json.dumps({'schemaVersion': 2, 'manifests': [desc]}).encode())
        add(tar, 'manifest.json', json.dumps([{'Config': 'blobs/sha256/' + config_desc['digest'][7:],
            'RepoTags': None, 'Layers': ['blobs/sha256/' + layer_desc['digest'][7:]]}]).encode())
    raw_tar = archive.getvalue()
    manifest = {'sha256': ('0' * 64 if bad_tar else checksum(raw_tar)[7:]), 'imageId': desc['digest'],
                'revision': SHA, 'runId': RUN, 'runAttempt': attempt}
    bundle = root / 'artifact.zip'
    with zipfile.ZipFile(bundle, 'w') as output:
        output.writestr('image.tar', raw_tar)
        output.writestr('manifest.json', json.dumps(manifest))
        if extra:
            output.writestr(extra, b'invalid')
    return bundle, desc['digest'], checksum(bundle.read_bytes())


def runtime_value(compose):
    return {'Id': OLD_ID, 'Name': '/' + CONTAINER, 'Image': OLD,
            'Created': '2026-01-01T00:00:00Z', 'RestartCount': 0,
            'State': {'Running': True, 'Status': 'running', 'ExitCode': 0, 'Pid': os.getpid(),
                      'StartedAt': '2026-01-01T00:00:01Z'},
            'Config': {'Image': OLD, 'User': '1000:1000', 'WorkingDir': '/app/apps/x-collector',
                       'Entrypoint': ['python', GUARD, 'container-exec'], 'Cmd': ['python', '-m', 'x_collector'],
                       'Env': ['X_COLLECTOR_SCWEET_DB_PATH=/var/lib/social-monitor-x/state.db', 'FIXTURE=public'],
                       'Labels': {'com.docker.compose.project': 'platform-social-monitor',
                                  'com.docker.compose.service': SERVICE,
                                  'com.docker.compose.project.config_files': str(compose),
                                  'com.docker.compose.config-hash': CONFIG_HASH}},
            'HostConfig': {'RestartPolicy': {'Name': 'unless-stopped', 'MaximumRetryCount': 0},
                           'OomKillDisable': False},
            'NetworkSettings': {'Networks': {NETWORK['Name']: {'NetworkID': NETWORK['Id'],
                'Aliases': [CONTAINER, SERVICE, OLD_ID[:12]], 'IPAMConfig': None,
                'EndpointID': 'dynamic', 'IPAddress': '192.0.2.2'}}},
            'Mounts': [{'Type': 'bind', 'Source': source, 'Destination': target, 'RW': writable}
                       for source, target, writable in sorted(MOUNTS)]}


class DockerModel:
    def __init__(self, root, item):
        compose = root / 'compose.json'; compose.write_text('{}')
        self.c = {'project': 'platform-social-monitor', 'compose_files': [str(compose)],
                  'required_non_targets': {SERVICE: CONTAINER}}
        self.item = item
        self.x_roots = []
        for index in range(6):
            path = root / ('x-root-' + str(index) + '.json'); path.write_text('{}')
            self.x_roots.append(str(path))
        project = root / 'x-project'; project.mkdir()
        self.baseline = root / 'x-component.compose.json'; self.baseline.write_text('{}'); self.baseline.chmod(0o600)
        self.model_roots = [str(self.baseline)]
        self.x_configuration = {'version': 1, 'project_directory': str(project),
                                'compose_files': self.model_roots, 'env_files': []}
        self.value = runtime_value(','.join(self.x_roots))
        self.before = copy.deepcopy(NETWORK_MODEL)
        self.before['services'][SERVICE].update(image=OLD, restart='unless-stopped')
        self.network = copy.deepcopy(NETWORK)
        self.non_targets = {'api': {'id': 'api-original'}, 'worker': {'id': 'worker-original'}}
        self.effects, self.commands = [], []
        self.image_tags = {}
        self.hold_stop, self.fail_create_after_effect, self.fail_start_after_effect = False, False, False
        self.generation = 0

    def target(self):
        v = self.value
        return {'id': v['Id'], 'name': v['Name'], 'image': v['Image'], 'service': SERVICE,
                'project': self.c['project'], 'running': v['State']['Running'], 'started': v['State']['StartedAt']}

    def snapshot(self, **kwargs):
        check(kwargs.get('target_services') == (SERVICE,), 'fixture-target-scope')
        return copy.deepcopy(self.non_targets), [self.target()]

    def compose_fingerprint(self): return digest(self.before)
    def compose(self, override=None): return ['fixture-compose'] + ([str(override)] if override else [])
    def model(self, override=None):
        result = copy.deepcopy(self.before)
        if override:
            for service, changes in json.loads(Path(override).read_text())['services'].items():
                result['services'][service].update(changes)
        return result

    def command(self, argv, data=None):
        self.commands.append(argv)
        if '--hash' in argv:
            return (SERVICE + ' ' + CONFIG_HASH).encode()
        if 'up' in argv and '--no-start' in argv:
            check(argv[-1] == SERVICE and '--no-deps' in argv and '--no-build' in argv
                  and argv[-3:-1] == ['--pull', 'never'], 'fixture-create')
            self.effects.append('create')
            image = json.loads(Path(argv[1]).read_text())['services'][SERVICE]['image']
            if image == self.value['Image'] and '--force-recreate' not in argv:
                self.effects.append('compose-reuse')
                return b''
            self.generation += 1
            self.value['Id'] = ('d' if self.generation % 2 else 'f') * 64
            self.value['Image'] = self.value['Config']['Image'] = image
            self.value['NetworkSettings']['Networks'][NETWORK['Name']]['Aliases'] = [CONTAINER, SERVICE]
            self.value['State'].update(Running=False, Status='created', StartedAt='0001-01-01T00:00:00Z')
            self.value['Created'] = datetime.now(timezone.utc).isoformat()
            self.value['Config']['Labels']['com.docker.compose.project.config_files'] = ','.join(self.model_roots) + ',' + argv[1]
            self.value['HostConfig']['RestartPolicy'] = {'Name': 'unless-stopped', 'MaximumRetryCount': 0}
            if self.fail_create_after_effect:
                self.fail_create_after_effect = False
                raise RuntimeError('synthetic interruption')
            return b''
        check('exec' in argv and argv[-1].endswith("print(json.dumps({'ready':True}))\n"), 'fixture-probe')
        return b'{"ready":true}' if self.value['State']['Running'] else b'{"ready":false}'

    def docker(self, *args):
        self.commands.append(list(args))
        if args[:2] == ('image', 'inspect'): return b'[]'
        if args[:2] == ('image', 'ls'):
            tag = next(arg.removeprefix('reference=') for arg in args if arg.startswith('reference='))
            return self.image_tags.get(tag, '').encode()
        if args[:2] == ('image', 'tag'):
            self.image_tags[args[3]] = args[2]
            self.effects.append('retain')
            return b''
        if args[:2] == ('image', 'rm'):
            self.image_tags.pop(args[2], None)
            self.effects.append('retire')
            return b''
        if args[:2] == ('ps', '-aq'):
            return self.value['Id'].encode() if args[-1] == 'ancestor=' + self.value['Image'] else b''
        if args[:2] == ('network', 'inspect'):
            check(args[2:] == (NETWORK['Name'],), 'fixture-network-scope')
            return json.dumps([self.network]).encode()
        if args[0] == 'inspect': return json.dumps([self.value]).encode()
        check(args[-1] == self.value['Id'], 'fixture-exact-container')
        self.effects.append(args[0])
        if args[0] == 'update':
            name = args[1].split('=', 1)[1]
            self.value['HostConfig']['RestartPolicy'] = {'Name': name, 'MaximumRetryCount': 0}
        elif args[0] == 'kill':
            check(args[1:3] == ('--signal', 'SIGTERM'), 'fixture-graceful-only')
            if not self.hold_stop: self.value['State'].update(Running=False, Status='exited')
        elif args[0] == 'start':
            self.value['State'].update(Running=True, Status='running', StartedAt=datetime.now(timezone.utc).isoformat())
            if self.fail_start_after_effect:
                self.fail_start_after_effect = False
                raise RuntimeError('synthetic interruption')
        return b''

    def evidence(self, verb, binding):
        check(verb == 'x-release-evidence' and all(str(binding[k]) == str(self.item[k]) for k in binding), 'fixture-ci')
        return {'policy': 'x-component-ci-v1', 'artifact': {'digest': self.item['archive_sha256']}}
    def image(self, image): return {'labels': {'org.opencontainers.image.revision': '9' * 40}}
    def import_image(self, path, admission): self.effects.append('import')
    def retain(self, images): self.effects.append('retain')
