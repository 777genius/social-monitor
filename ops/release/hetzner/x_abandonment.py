"""Root-local abandonment of forward preparation that never published a stop intent."""
from datetime import datetime, timezone
import os
import re
import time
from contract import DIGEST, KEY, Denied, atomic, digest, read_json, require
from x_retention import finish_retention

SCHEMA = 'social-monitor-x-preparation-reconciliation-v1'
DISPOSITION = 'abandoned-preparation'
JOURNAL_FIELDS = {'admission', 'direction', 'phase', 'outcome', 'origin_id',
                  'started_at_ns', 'origin_started_at', 'origin_restart_count'}
RECEIPT_FIELDS = {'schema', 'disposition', 'key', 'admission_sha256', 'journal_sha256',
                  'container_id', 'image_id', 'origin_started_at', 'origin_restart_count',
                  'snapshot_sha256', 'observed_at_ns'}


def started(value):
    if not isinstance(value, str) or not 0 < len(value) <= 64:
        return False
    try:
        parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
        return parsed.tzinfo is not None and parsed.utcoffset() == timezone.utc.utcoffset(None) and parsed.year >= 1970
    except ValueError:
        return False


def eligible(root, key, admission, tx):
    if (not isinstance(key, str) or not re.fullmatch(KEY, key)
            or not isinstance(admission, dict) or not isinstance(tx, dict)
            or set(tx) != JOURNAL_FIELDS or tx.get('admission') != admission
            or tx.get('direction') != 'activate' or tx.get('phase') != 'prepared'
            or tx.get('outcome') is not None or type(tx.get('started_at_ns')) is not int
            or tx['started_at_ns'] <= 0 or not started(tx.get('origin_started_at'))
            or type(tx.get('origin_restart_count')) is not int or tx['origin_restart_count'] < 0
            or not isinstance(tx.get('origin_id'), str) or not re.fullmatch(r'[0-9a-f]{64}', tx['origin_id'])
            or tx['origin_id'] != admission.get('previous_container_id')
            or key != admission.get('sha', '') + '-' + admission.get('ci_run_id', '')):
        return False
    return all(not path.exists() and not path.is_symlink() for path in
               (root / 'receipts' / (key + suffix + '.json') for suffix in ('', '-rollback')))


def preparation_abandoned(root, key, admission, tx):
    """A disposition closes only its unchanged, original forward-preparation journal."""
    try:
        if not eligible(root, key, admission, tx):
            return False
        receipt = read_json(root / 'release-reconciliations' / (key + '.json'))
        return (isinstance(receipt, dict) and set(receipt) == RECEIPT_FIELDS
            and receipt['schema'] == SCHEMA and receipt['disposition'] == DISPOSITION
            and receipt['key'] == key and receipt['admission_sha256'] == digest(admission)
            and receipt['journal_sha256'] == digest(tx)
            and receipt['container_id'] == tx['origin_id']
            and receipt['image_id'] == admission['previous_image_id']
            and receipt['origin_started_at'] == tx['origin_started_at']
            and type(receipt['origin_restart_count']) is int
            and receipt['origin_restart_count'] == tx['origin_restart_count']
            and isinstance(receipt['snapshot_sha256'], str) and re.fullmatch(DIGEST, receipt['snapshot_sha256']) is not None
            and type(receipt['observed_at_ns']) is int and receipt['observed_at_ns'] > 0)
    except (Denied, OSError, ValueError, TypeError, KeyError):
        return False


def original_owner(admission, tx, target, value):
    require(isinstance(target, dict) and isinstance(value, dict)
            and target.get('id') == value.get('Id') == tx['origin_id']
            and target.get('image') == admission['previous_image_id']
            and target.get('running') is True and value.get('State', {}).get('Running') is True
            and target.get('started') == value['State'].get('StartedAt') == tx['origin_started_at']
            and type(value.get('RestartCount')) is int
            and value['RestartCount'] == tx['origin_restart_count'], 'x-preparation-owner-changed')
    require('ExecIDs' in value and value['ExecIDs'] in (None, []), 'x-preparation-active-exec')


def reconcile_preparation(release, key, *, transaction_closed, historical_admission):
    """Caller holds controller.lock; no remote verb or stop/start authority is granted."""
    require(os.geteuid() == 0, 'x-reconciliation-root')
    require(isinstance(key, str) and re.fullmatch(KEY, key), 'x-reconciliation-binding')
    path, receipt_path = (release.path(family, key) for family in ('transactions', 'release-reconciliations'))
    admission, tx = historical_admission(release.root, key), read_json(path)
    require(eligible(release.root, key, admission, tx), 'x-preparation-not-abandonable')
    if receipt_path.exists() or receipt_path.is_symlink():
        require(preparation_abandoned(release.root, key, admission, tx), 'x-reconciliation-binding')
    release.exclusive(key)
    before, target, value = release.observe(admission, historical_snapshot=False, transitional=True)
    original_owner(admission, tx, target, value)
    with release.host.ownership(admission['database'], exclusive=True):
        snapshot, observed, value = release.observe(admission, historical_snapshot=False, transitional=True)
        require(snapshot == before and observed == target, 'x-preparation-snapshot-changed')
        original_owner(admission, tx, observed, value)
        release.host.model_matches(value, key)
        if value['HostConfig']['RestartPolicy'] != admission['restart_policy']:
            require(value['HostConfig']['RestartPolicy'] == {'Name': 'no', 'MaximumRetryCount': 0},
                    'x-restart-changed')
            release.host.restore_restart(target['id'], admission['restart_policy'])
        after, final, inspected = release.observe(admission, historical_snapshot=False)
        require(after == before and final == target, 'x-preparation-snapshot-changed')
        original_owner(admission, tx, final, inspected)
        require(inspected['HostConfig']['RestartPolicy'] == admission['restart_policy'], 'x-restart-changed')
        require(read_json(path) == tx and historical_admission(release.root, key) == admission,
                'x-reconciliation-binding')
        if receipt_path.exists():
            receipt = read_json(receipt_path)
        else:
            receipt = {'schema': SCHEMA, 'disposition': DISPOSITION, 'key': key,
                'admission_sha256': digest(admission), 'journal_sha256': digest(tx),
                'container_id': target['id'], 'image_id': admission['previous_image_id'],
                'origin_started_at': tx['origin_started_at'], 'origin_restart_count': tx['origin_restart_count'],
                'snapshot_sha256': digest(after), 'observed_at_ns': time.time_ns()}
            atomic(receipt_path, receipt, immutable=True)
        require(preparation_abandoned(release.root, key, admission, tx) and transaction_closed(path),
                'x-reconciliation-binding')
        finish_retention(release.core, release.root, key, admission,
                         transaction_closed=transaction_closed, historical_admission=historical_admission)
        return receipt
