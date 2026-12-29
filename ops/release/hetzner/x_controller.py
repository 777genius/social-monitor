"""Standalone X release and explicit refresh; never a member of the app cohort."""
import os
import re
from pathlib import Path
import shutil
import tempfile
import time
from cohort_backend_receive import receive_budget
from bounds import receive_bytes
from contract import DIGEST, KEY, RUN, SHA, atomic, digest, read_json, require, sync_dir, trusted
from x_archive import inspect_bundle, publish_artifact
from x_abandonment import preparation_abandoned, reconcile_preparation
from x_host import SERVICE, XHost
from x_retention import finish_retention, retain_images

TERMINAL = ('activated', 'rolled-back')


def historical_admission(root, key):
    if not isinstance(key, str) or not re.fullmatch(KEY, key):
        return None
    path = root / 'admissions' / (key + '.json')
    if not path.exists():
        return None
    item = read_json(path)
    patterns = {'sha': SHA, 'ci_run_id': RUN, 'ci_run_attempt': RUN, 'image_id': DIGEST,
                'previous_image_id': DIGEST, 'archive_sha256': DIGEST,
                'runtime_sha256': DIGEST, 'snapshot_sha256': DIGEST}
    if not isinstance(item, dict) or not all(isinstance(item.get(k), str) and re.fullmatch(p, item[k])
                                            for k, p in patterns.items()):
        return None
    database = item.get('database')
    if (not isinstance(database, dict) or set(database) != {'relative', 'device', 'inode'}
            or not isinstance(database['relative'], str)
            or not re.fullmatch(r'[A-Za-z0-9_./-]{1,200}', database['relative'])
            or any(part in ('', '.', '..') for part in database['relative'].split('/'))
            or type(database['device']) is not int or database['device'] < 0
            or type(database['inode']) is not int or database['inode'] <= 0):
        return None
    return item if item['sha'] + '-' + item['ci_run_id'] == key else None


def receipt_matches(receipt, admission, outcome, container):
    return (isinstance(receipt, dict) and isinstance(container, str)
            and re.fullmatch(r'[0-9a-f]{64}', container) is not None
            and receipt.get('schema') == 'social-monitor-x-release-receipt-v1'
            and receipt.get('outcome') == outcome and receipt.get('scope') == [SERVICE]
            and receipt.get('container_id') == container
            and type(receipt.get('started_at_ns')) is int and receipt['started_at_ns'] > 0
            and receipt.get('admission_sha256') == digest(admission)
            and all(receipt.get(k) == admission[k] for k in
                    ('sha', 'ci_run_id', 'ci_run_attempt', 'image_id', 'archive_sha256', 'previous_image_id',
                     'database', 'runtime_sha256', 'snapshot_sha256'))
            and receipt.get('active_image_id') == admission['image_id' if outcome == 'activated' else 'previous_image_id'])


def transaction_closed(path):
    tx = read_json(path)
    if not isinstance(tx, dict):
        return False
    root = path.parent.parent
    admission = historical_admission(root, path.stem)
    if admission is None or tx.get('admission') != admission:
        return False
    if preparation_abandoned(root, path.stem, admission, tx):
        return True
    if tx.get('phase') != 'finished' or tx.get('outcome') not in TERMINAL:
        return False
    outcome = tx['outcome']
    if tx.get('direction') != ('activate' if outcome == 'activated' else 'rollback'):
        return False
    suffix = '-rollback' if outcome == 'rolled-back' else ''
    receipt_path = root / 'receipts' / (path.stem + suffix + '.json')
    if not receipt_path.exists():
        return False
    receipt = read_json(receipt_path)
    return (receipt_matches(receipt, admission, outcome, tx.get('created_id'))
            and type(tx.get('started_at_ns')) is int and tx['started_at_ns'] > 0
            and receipt.get('started_at_ns') == tx['started_at_ns'])


def refresh_closed(path):
    value = read_json(path)
    fields = {'schema', 'admission_sha256', 'container_id', 'username', 'intent', 'phase'}
    if not isinstance(value, dict) or set(value) not in (fields, fields | {'result'}):
        return False
    patterns = {'admission_sha256': DIGEST, 'container_id': r'[0-9a-f]{64}',
                'username': r'[A-Za-z0-9_]{1,15}', 'intent': RUN}
    if not all(isinstance(value.get(k), str) and re.fullmatch(p, value[k]) for k, p in patterns.items()):
        return False
    key, separator, intent = path.stem.rpartition('-')
    if (not separator or value['schema'] != 'social-monitor-x-session-refresh-receipt-v1'
            or intent != value['intent']):
        return False
    root = path.parent.parent
    if value['phase'] in ('applied', 'finished'):
        if value.get('result') not in ('updated', 'unchanged', 'refused'):
            return False
    elif value['phase'] == 'intent' and set(value) == fields:
        resolution_path = root / 'refresh-reconciliations' / path.name
        if not resolution_path.exists():
            return False
        resolution = read_json(resolution_path)
        if (not isinstance(resolution, dict) or set(resolution) != {
                'schema', 'intent_sha256', 'admission_sha256', 'container_id', 'intent',
                'disposition', 'observed_at_ns'}
                or resolution.get('schema') != 'social-monitor-x-refresh-reconciliation-v1'
                or resolution.get('intent_sha256') != digest(value)
                or resolution.get('disposition') != 'abandoned-unknown'
                or type(resolution.get('observed_at_ns')) is not int or resolution['observed_at_ns'] <= 0
                or any(resolution.get(k) != value[k] for k in ('admission_sha256', 'container_id', 'intent'))):
            return False
    else:
        return False
    admission = historical_admission(root, key)
    tx_path, receipt_path = root / 'transactions' / (key + '.json'), root / 'receipts' / (key + '.json')
    if admission is None or not tx_path.exists() or not receipt_path.exists():
        return False
    tx, receipt = read_json(tx_path), read_json(receipt_path)
    # Rollback replaces the created ID but retains the historically active origin.
    return (value['admission_sha256'] == digest(admission) and isinstance(tx, dict)
            and tx.get('admission') == admission and receipt_matches(receipt, admission, 'activated', value['container_id'])
            and ((tx.get('direction') == 'activate' and tx.get('created_id') == value['container_id'])
                 or (tx.get('direction') == 'rollback' and tx.get('origin_id') == value['container_id'])))


class XRelease:
    def __init__(self, core):
        self.core, self.root = core, core.state / 'x'
        self.host = XHost(core.host, self.root)

    def path(self, family, key, suffix='.json'):
        return self.root / family / (key + suffix)

    def initialize(self):
        for path in (self.root, *(self.root / n for n in
                ('inbox', 'imports', 'admissions', 'transactions', 'receipts', 'overrides', 'refresh',
                 'refresh-reconciliations', 'release-reconciliations'))):
            path.mkdir(mode=0o700, exist_ok=True); trusted(path, directory=True)

    def exclusive(self, key, refresh_reconciliation=None):
        self.core.exclusive('x-' + key, refresh_reconciliation=refresh_reconciliation)
        for path in (self.root / 'transactions').glob('*.json'):
            require(path == self.path('transactions', key) or transaction_closed(path),
                    'unfinished-x-release')
        for path in (self.root / 'refresh').glob('*.json'):
            require(path == refresh_reconciliation or refresh_closed(path), 'x-refresh-unknown')

    def authority(self, item):
        binding = {**self.core.binding(item), 'ci_run_attempt': item['ci_run_attempt'],
                   'archive_bytes': str(item['archive_bytes'])}
        proof = self.core.host.evidence('x-release-evidence', binding)
        require(proof.get('policy') == 'x-component-ci-v1', 'x-ci-policy')
        return proof['artifact']

    def observe(self, admission=None, complete=True, transitional=False, historical_snapshot=True,
                snapshot_denial='x-non-target-changed'):
        snapshot, target = self.host.snapshot(complete)
        value = self.host.inspect(target) if target else None
        if value:
            self.host.roots(value)
        if admission:
            if historical_snapshot:
                require(digest(snapshot) == admission['snapshot_sha256'], snapshot_denial)
            require(self.host.compose_fingerprint() == admission['compose_hash'], 'x-compose-changed')
            if value:
                require(target['image'] in (admission['image_id'], admission['previous_image_id'])
                        and self.host.runtime_policy(value) == admission['runtime_sha256']
                        and self.host.database(value) == admission['database'], 'x-runtime-changed')
                allowed = [admission['restart_policy']]
                if transitional:
                    allowed.append({'Name': 'no', 'MaximumRetryCount': 0})
                require(value['HostConfig']['RestartPolicy'] in allowed, 'x-restart-changed')
        return snapshot, target, value

    def archive(self, item, key):
        key += '-' + item['ci_run_attempt']
        path = self.path('inbox', key, '.zip')
        require(path.stat().st_size == item['archive_bytes'], 'x-artifact-size')
        return inspect_bundle(path, item['archive_sha256'], item['image_id'], item['sha'],
                              item['ci_run_id'], item['ci_run_attempt'], self.path('inbox', key, '.tar'))

    def receive(self, args, stream):
        sha, run, attempt, checksum, image, count = args
        key, size = sha + '-' + run, int(count)
        require(size <= min(self.core.c['max_archive_bytes'], 10_000_000_000), 'archive-size-limit')
        item = {'sha': sha, 'ci_run_id': run, 'ci_run_attempt': attempt,
                'archive_sha256': checksum, 'image_id': image, 'archive_bytes': size}
        admitted = self.path('admissions', key)
        if admitted.exists():
            previous = self.admission(key)
            require(all(previous.get(k) == v for k, v in item.items()), 'x-admitted-artifact-conflict')
        previous_import = read_json(self.path('imports', key)) if self.path('imports', key).exists() else None
        stage = key + '-' + attempt
        artifact = self.authority(item)  # Independent CI custody before accepting candidate bytes.
        require(shutil.disk_usage(self.root).free >= size * 2 + 2 * 1024**3, 'disk-space')
        fd, name = tempfile.mkstemp(prefix='.upload-', dir=self.root / 'inbox')
        try:
            with os.fdopen(fd, 'wb') as output:
                receive_bytes(stream, output, size, receive_seconds=receive_budget(size), idle_seconds=30)
                output.flush(); os.fsync(output.fileno())
            metadata = inspect_bundle(Path(name), checksum, image, sha, run, attempt,
                                      self.path('inbox', stage, '.tar'))
            publish_artifact(Path(name), self.path('inbox', stage, '.zip'), checksum, 'x-artifact-conflict')
            item.update(metadata, artifact=artifact)
            atomic(self.path('imports', key), item, immutable=admitted.exists())
            if previous_import and previous_import['ci_run_attempt'] != attempt and not admitted.exists():
                for suffix in ('.zip', '.tar'):
                    self.path('inbox', key + '-' + previous_import['ci_run_attempt'], suffix).unlink(missing_ok=True)
                sync_dir(self.root / 'inbox')
            return item
        finally:
            os.unlink(name)

    def admit(self, key):
        self.exclusive(key)
        item = read_json(self.path('imports', key))
        admitted = None
        if self.path('admissions', key).exists():
            admitted = self.admission(key)
            fields = ('sha', 'ci_run_id', 'ci_run_attempt', 'archive_sha256', 'image_id', 'archive_bytes',
                      'image_graph', 'tar_sha256', 'tar_bytes', 'sdk', 'source_files', 'image_env_sha256', 'artifact')
            require(item == {field: admitted.get(field) for field in fields}, 'x-admitted-artifact-conflict')
            path = self.path('transactions', key)
            if path.exists() and transaction_closed(path):
                # A completed immutable admission is historical evidence; retention
                # has already removed its payloads. This does not authorize cutover.
                return admitted
        require(self.authority(item) == item['artifact'], 'x-artifact-authority-changed')
        require(self.archive(item, key) == {k: item[k] for k in
                ('image_graph', 'tar_sha256', 'tar_bytes', 'sdk', 'source_files', 'image_env_sha256')}, 'x-artifact-changed')
        if admitted is not None:
            return admitted
        snapshot, target, value = self.observe()
        require(self.host.image_environment(target['image']) == item['image_env_sha256'],
                'x-image-environment-changed')
        database = self.host.database(value)
        require(value['HostConfig']['RestartPolicy'] == self.host.configured_restart(), 'x-restart-config-drift')
        with self.host.ownership(database):
            self.host.model_matches(value, key)
            require(self.host.ready(target, target['image']), 'x-previous-unready')
            admission = {**item, 'previous_image_id': target['image'], 'previous_container_id': target['id'],
                'previous_sha': self.core.previous_revision(target['image']), 'database': database,
                'snapshot_sha256': digest(snapshot), 'runtime_sha256': self.host.runtime_policy(value),
                'compose_hash': self.host.compose_fingerprint(),
                'restart_policy': value['HostConfig']['RestartPolicy']}
            atomic(self.path('admissions', key), admission, immutable=True)
            return admission

    def admission(self, key):
        value = read_json(self.path('admissions', key))
        require(value['sha'] + '-' + value['ci_run_id'] == key, 'x-admission-binding')
        return value

    def current(self, key, *, readiness=True):
        require(readiness or os.geteuid() == 0, 'x-reconciliation-root')
        admission = self.admission(key)
        tx = read_json(self.path('transactions', key))
        require(transaction_closed(self.path('transactions', key))
                and tx.get('admission') == admission and tx.get('outcome') == 'activated'
                and tx.get('phase') == 'finished', 'x-not-qualified-active')
        receipt = read_json(self.path('receipts', key))
        require(receipt.get('admission_sha256') == digest(admission) and receipt.get('outcome') == 'activated'
                and receipt.get('container_id') == tx['created_id'], 'x-receipt-binding')
        snapshot, target, value = self.observe(admission, historical_snapshot=False)
        require(target['id'] == tx['created_id'] and target['image'] == admission['image_id'],
                'x-not-qualified-active')
        require(value['State']['Running'] == target['running']
                and value['State']['StartedAt'] == target['started'], 'x-verification-changed')
        if readiness:
            require(target['running'] and self.host.ready(target, admission['image_id']), 'x-not-qualified-active')
        after, observed, inspected = self.observe(admission, historical_snapshot=False)
        require(after == snapshot and observed == target
                and inspected['State']['Running'] == target['running']
                and inspected['State']['StartedAt'] == target['started']
                and inspected['RestartCount'] == value['RestartCount'], 'x-verification-changed')
        return admission, tx, target, inspected

    def finish(self, key, admission, tx, target, rollback):
        image = admission['previous_image_id'] if rollback else admission['image_id']
        before, observed, value = self.observe(admission)
        require(observed == target and value['State']['Running'] == target['running']
                and value['State']['StartedAt'] == target['started'], 'x-finish-target-changed')
        require(self.host.ready(target, image), 'x-unready')
        after, observed, inspected = self.observe(admission)
        require(after == before and observed == target
                and inspected['State']['Running'] == target['running']
                and inspected['State']['StartedAt'] == target['started']
                and inspected['RestartCount'] == value['RestartCount'], 'x-finish-target-changed')
        receipt = {'schema': 'social-monitor-x-release-receipt-v1', **self.core.binding(admission),
            'ci_run_attempt': admission['ci_run_attempt'], 'admission_sha256': digest(admission),
            'scope': [SERVICE], 'container_id': target['id'], 'active_image_id': image,
            'previous_image_id': admission['previous_image_id'], 'database': admission['database'],
            'runtime_sha256': admission['runtime_sha256'], 'snapshot_sha256': admission['snapshot_sha256'],
            'outcome': 'rolled-back' if rollback else 'activated', 'started_at_ns': tx['started_at_ns']}
        atomic(self.path('receipts', key + ('-rollback' if rollback else '')), receipt, immutable=True)
        tx.update(phase='finished', outcome=receipt['outcome'])
        atomic(self.path('transactions', key), tx)
        finish_retention(self.core, self.root, key, admission,
                         transaction_closed=transaction_closed, historical_admission=historical_admission)
        return receipt

    def activate(self, key, rollback=False):
        self.exclusive(key)
        disposition = self.path('release-reconciliations', key)
        require(not disposition.exists() and not disposition.is_symlink(), 'x-release-abandoned')
        admission, path = self.admission(key), self.path('transactions', key)
        tx = read_json(path) if path.exists() else None
        require(tx is None or tx.get('admission') == admission, 'x-transaction-binding')
        require(not rollback or tx is not None, 'x-rollback-unstarted')
        if rollback:
            self.observe(admission, transitional=True, snapshot_denial='x-rollback-window-closed')
        if tx:
            require(type(tx.get('started_at_ns')) is int and tx['started_at_ns'] > 0
                    and isinstance(tx.get('origin_id'), str) and re.fullmatch(r'[0-9a-f]{64}', tx['origin_id'])
                    and tx.get('direction') in ('activate', 'rollback'), 'x-journal-unknown')
            if tx.get('phase') in ('created', 'start-intent', 'finished'):
                require(isinstance(tx.get('created_id'), str)
                        and re.fullmatch(r'[0-9a-f]{64}', tx['created_id']), 'x-journal-unknown')
        if tx and tx.get('outcome') in TERMINAL:
            require(transaction_closed(path), 'x-journal-unknown')
            if rollback and tx['outcome'] == 'activated':
                tx = {**tx, 'phase': 'prepared', 'outcome': None, 'direction': 'rollback',
                      'origin_id': tx['created_id'], 'started_at_ns': time.time_ns()}
                tx.pop('created_id', None)
            else:
                require(rollback == (tx['outcome'] == 'rolled-back'), 'x-direction-conflict')
                if not rollback:
                    self.current(key)
                else:
                    _, target, _ = self.observe(admission)
                    require(target['id'] == tx['created_id'] and self.host.ready(target, admission['previous_image_id']),
                            'x-not-qualified-active')
                finish_retention(self.core, self.root, key, admission,
                                 transaction_closed=transaction_closed, historical_admission=historical_admission)
                return read_json(self.path('receipts', key + ('-rollback' if rollback else '')))
        if tx:
            require(tx.get('phase') in ('prepared', 'stop-intent', 'stopped', 'candidate-exited', 'create-intent', 'created', 'start-intent'),
                    'x-journal-unknown')
            if rollback and tx['direction'] != 'rollback':
                # Reconcile only an observed exact origin or the one journaled create.
                _, observed, observed_value = self.observe(admission, transitional=True)
                if observed['id'] != tx['origin_id']:
                    require(tx.get('phase') in ('create-intent', 'created', 'start-intent')
                            and observed['image'] == admission['image_id'], 'x-rollback-target-drift')
                    if tx.get('created_id'):
                        require(observed['id'] == tx['created_id'], 'x-rollback-target-drift')
                    else:
                        require(tx['phase'] == 'create-intent', 'x-rollback-target-drift')
                        self.host.created_after(observed_value, tx['create_at_ns'])
                phase = 'stop-intent' if observed['id'] == tx['origin_id'] and tx['phase'] == 'stop-intent' else 'prepared'
                stop_process = tx.get('stop_process')
                tx = {'admission': admission, 'phase': phase, 'direction': 'rollback',
                      'origin_id': observed['id'], 'outcome': None, 'started_at_ns': time.time_ns()}
                if phase == 'stop-intent':
                    tx['stop_process'] = stop_process
                atomic(path, tx)
            require(tx['direction'] == ('rollback' if rollback else 'activate'), 'x-direction-conflict')
        _, target, value = self.observe(admission, transitional=True)
        if tx is None:
            require(target['id'] == admission['previous_container_id']
                    and target['image'] == admission['previous_image_id'], 'x-previous-drift')
            require(self.authority(admission) == admission['artifact'], 'x-authority-changed')
            self.archive(admission, key)
            tx = {'admission': admission, 'direction': 'activate', 'phase': 'prepared',
                  'origin_id': target['id'], 'origin_started_at': value['State']['StartedAt'],
                  'origin_restart_count': value['RestartCount'],
                  'started_at_ns': time.time_ns(), 'outcome': None}
        image = admission['previous_image_id'] if rollback else admission['image_id']
        with self.host.ownership(admission['database'], exclusive=True) as share:
            if (rollback and tx['phase'] == 'prepared' and target['running']
                    and target['id'] == admission['previous_container_id']
                    and target['image'] == admission['previous_image_id']):
                # Preserve the exact original live owner before any image cutover.
                self.host.model_matches(value, key)
                tx.update(phase='start-intent', created_id=target['id'])
                atomic(path, tx)
            if tx['phase'] == 'prepared':
                self.host.model_matches(value, key)
                require(target['id'] == tx['origin_id'], 'x-target-drift')
                # Publish authority only after native ownership and model parity
                # succeed; a held/leased refusal must not authorize a later stale start.
                atomic(path, tx, immutable=not path.exists())
                if not rollback:
                    self.core.host.import_image(self.path('inbox', key + '-' + admission['ci_run_attempt'], '.tar'), admission)
                retain_images(self.core, self.root, admission)
                def before_signal():
                    _, dispatch_target, dispatch_value = self.observe(admission, transitional=True,
                        snapshot_denial='x-rollback-window-closed' if rollback else 'x-non-target-changed')
                    require(dispatch_target == target
                            and dispatch_value['State']['Running'] == target['running'] == value['State']['Running']
                            and dispatch_value['State']['StartedAt'] == target['started'] == value['State']['StartedAt']
                            and dispatch_value['RestartCount'] == value['RestartCount'], 'x-stop-process-changed')
                    tx['stop_process'] = {'started_at': dispatch_value['State']['StartedAt'],
                                          'restart_count': dispatch_value['RestartCount']}
                    tx['phase'] = 'stop-intent'; atomic(path, tx)
                if target['running']:
                    self.host.term(target, value, admission['restart_policy'], before_signal)
                elif (rollback and target['id'] != admission['previous_container_id']
                      and target['image'] == admission['image_id']):
                    # This exact journaled candidate had already exited (or never
                    # started). No stop was dispatched and no drain is pending.
                    self.host.restart_policy(target, {'Name': 'no', 'MaximumRetryCount': 0})
                    _, observed, inspected = self.observe(admission, transitional=True,
                        snapshot_denial='x-rollback-window-closed')
                    require(observed == target and not inspected['State']['Running']
                            and inspected['State'].get('Status') in ('created', 'exited'), 'x-stop-target-drift')
                    tx['phase'] = 'candidate-exited'; atomic(path, tx)
                else:
                    before_signal()
            if tx['phase'] == 'stop-intent':
                # Never replay SIGTERM or invent drain completion after an unknown effect.
                _, target, value = self.observe(admission, transitional=True)
                require(target['id'] == tx['origin_id'], 'x-stop-target-drift')
                require(tx.get('stop_process') == {'started_at': value['State']['StartedAt'],
                        'restart_count': value['RestartCount']}, 'x-stop-process-changed')
                if target['running']:
                    return {'phase': 'draining', **self.core.binding(admission)}
                if value['State'].get('ExitCode') != 0:
                    self.host.restore_restart(target['id'], admission['restart_policy'])
                    require(False, 'x-graceful-stop-unproved')
                tx['phase'] = 'stopped'; atomic(path, tx)
            if tx['phase'] in ('stopped', 'candidate-exited'):
                _, target, value = self.observe(admission, transitional=True)
                require(target['id'] == tx['origin_id'] and not target['running']
                        and not value['State']['Running'], 'x-stop-target-drift')
                if tx['phase'] == 'candidate-exited':
                    require(rollback and target['id'] != admission['previous_container_id']
                            and target['image'] == admission['image_id']
                            and value['State'].get('Status') in ('created', 'exited')
                            and value['HostConfig']['RestartPolicy'] == {'Name': 'no', 'MaximumRetryCount': 0},
                            'x-stop-target-drift')
                else:
                    require(value['State'].get('ExitCode') == 0, 'x-stop-target-drift')
                    require(tx.get('stop_process') == {'started_at': value['State']['StartedAt'],
                            'restart_count': value['RestartCount']}
                            and target['started'] == value['State']['StartedAt'], 'x-stop-process-changed')
                tx.update(phase='create-intent', create_at_ns=time.time_ns()); atomic(path, tx)
                self.host.create(image, self.path('overrides', key + ('-rollback' if rollback else '')), admission['compose_hash'])
            if tx['phase'] == 'create-intent':
                _, target, value = self.observe(admission, transitional=True)
                require(target['id'] != tx['origin_id'] and target['image'] == image
                        and value['State'].get('Status') == 'created', 'x-create-unobserved')
                self.host.created_after(value, tx['create_at_ns'])
                tx.update(phase='created', created_id=target['id']); atomic(path, tx)
            share()  # Native container-exec must be able to acquire its shared lock.
            if tx['phase'] == 'created':
                require(target['id'] == tx['created_id'] and not target['running']
                        and value['State'].get('Status') == 'created'
                        and value['State']['StartedAt'].startswith('0001-01-01T00:00:00')
                        and value['RestartCount'] == 0, 'x-created-target-drift')
                tx['phase'] = 'start-intent'; atomic(path, tx)
                self.core.host.docker('start', target['id'])
            _, target, value = self.observe(admission, transitional=True)
            require(target['id'] == tx['created_id'], 'x-start-target-drift')
            require(target['running'] or value['State'].get('Status') != 'created', 'x-start-unobserved')
            if not self.host.ready(target, image):
                return {'phase': 'starting', **self.core.binding(admission)}
            self.host.restart_policy(target, admission['restart_policy'])
            return self.finish(key, admission, tx, target, rollback)

    def recover(self, key):
        path = self.path('transactions', key)
        require(path.exists(), 'x-recover-unstarted')
        tx = read_json(path)
        require(isinstance(tx, dict) and tx.get('direction') in ('activate', 'rollback'), 'x-journal-unknown')
        return self.activate(key, rollback=tx['direction'] == 'rollback')

    def refresh(self, key, username, intent):
        self.exclusive(key)
        admission, tx, target, _ = self.current(key)
        path = self.path('refresh', key + '-' + intent)
        binding = {'admission_sha256': digest(admission), 'container_id': target['id'],
                   'username': username, 'intent': intent}
        if path.exists():
            old = read_json(path)
            require(all(old.get(k) == v for k, v in binding.items())
                    and old.get('phase') in ('applied', 'finished') and refresh_closed(path),
                    'x-refresh-unknown')
            if old['phase'] == 'applied':
                # The application result is durable; retry only readiness, never authentication.
                self.current(key)
                old = {**old, 'phase': 'finished'}
                atomic(path, old)
            return old
        # The application acquires its own run lock, validates the selected known
        # handle, every lease, cooldown, debit, self identity and full-row CAS.
        with self.host.ownership():
            record = {'schema': 'social-monitor-x-session-refresh-receipt-v1', **binding, 'phase': 'intent'}
            atomic(path, record, immutable=True)
            result = self.host.refresh(target, username)
            require(result in ('updated', 'unchanged', 'refused'), 'x-refresh-unknown')
            atomic(path, {**record, 'phase': 'applied', 'result': result})
            self.current(key)
            receipt = {'schema': 'social-monitor-x-session-refresh-receipt-v1',
                       **binding, 'phase': 'finished', 'result': result}
            atomic(path, receipt)
            return receipt

    def reconcile_refresh(self, key, intent):
        """Root-local disposition only; never exposed by the SSH command grammar."""
        require(os.geteuid() == 0, 'x-reconciliation-root')
        require(re.fullmatch(KEY, key) and re.fullmatch(RUN, intent), 'x-reconciliation-binding')
        path = self.path('refresh', key + '-' + intent)
        value = read_json(path)
        require(isinstance(value, dict) and set(value) == {
            'schema', 'admission_sha256', 'container_id', 'username', 'intent', 'phase'}
            and value.get('schema') == 'social-monitor-x-session-refresh-receipt-v1'
            and value.get('phase') == 'intent' and value.get('intent') == intent, 'x-refresh-unknown')
        self.exclusive(key, refresh_reconciliation=path)
        admission = self.admission(key)
        with self.host.ownership(admission['database'], exclusive=True):
            # Quiescence can be proved for an unready or stopped historical owner.
            # Both process observations occur under native ownership; this never
            # upgrades the unknown refresh result to success or permits its replay.
            current, _, target, inspected = self.current(key, readiness=False)
            require(current == admission and value['admission_sha256'] == digest(admission)
                    and value['container_id'] == target['id'], 'x-reconciliation-binding')
            require('ExecIDs' in inspected and inspected['ExecIDs'] in (None, []), 'x-refresh-still-running')
            resolution_path = self.path('refresh-reconciliations', key + '-' + intent)
            if resolution_path.exists():
                require(refresh_closed(path), 'x-reconciliation-binding')
                return read_json(resolution_path)
            resolution = {'schema': 'social-monitor-x-refresh-reconciliation-v1',
                'intent_sha256': digest(value), 'admission_sha256': digest(admission),
                'container_id': target['id'], 'intent': intent,
                'disposition': 'abandoned-unknown', 'observed_at_ns': time.time_ns()}
            atomic(resolution_path, resolution, immutable=True)
            require(refresh_closed(path), 'x-reconciliation-binding')
            return resolution

    def reconcile_preparation(self, key):
        return reconcile_preparation(self, key, transaction_closed=transaction_closed,
                                     historical_admission=historical_admission)

    def dispatch(self, verb, args, stream):
        require(verb in ('receive', 'admit', 'activate', 'recover', 'verify', 'rollback', 'receipt', 'session-refresh'), 'x-verb')
        require(not (self.core.state / 'latch.json').exists(), 'latched')
        self.host.configuration()
        self.initialize()
        if verb == 'receive':
            self.exclusive(args[0] + '-' + args[1])
            return self.receive(args, stream)
        if verb == 'receipt':
            return read_json(self.path('receipts', args[0]))
        key = args[0] + '-' + args[1]
        if verb == 'admit':
            return self.admit(key)
        if verb == 'recover':
            return self.recover(key)
        if verb == 'verify':
            admission, _, target, _ = self.current(key)
            return {'verified': True, **self.core.binding(admission), 'container_id': target['id'], 'scope': [SERVICE]}
        if verb == 'session-refresh':
            return self.refresh(key, args[2], args[3])
        return self.activate(key, rollback=verb == 'rollback')
