"""Read the existing, exact isolated restore v10 evidence; never start a restore."""
import json
import re

from contract import RUN, SHA, digest, require
from operator_config import private_bytes, sha_bytes
from exact_migration_policy import MIGRATION_SHA256

UNIT = 'social-monitor-restore-proof-20261128-v10.service'
INVOCATION = 'a927efb2e3624ea099454bcf2f9aa9b3'
SCRIPT = '/root/social-monitor-restore-proof-20261128-7f4e8d13/restore-check-v10.sh'
SCRIPT_SHA = 'sha256:3527312eb98b1ca3215a058eca0d63bd862a5672f18c06d31d30ecebc04efffb'
BACKUP = '20261128-042219F'
MANIFEST = 'sha256:b4674eb0323ac2d9e09b03a670ca2db318cdbddadf8ad600aefbe2f31413f343'
MESSAGES = (
    'RESTORE_PROOF_START backup=20261128-042219F segments=97',
    'RESTORE_PROOF_OK backup=20261128-042219F replay_to=000000010000001600000035 '
    'prisma=applied old=t|f|f new=t|t|f',
    'RESTORE_CLEANUP_OK',
)


def proof(config, runner, binding, now):
    require(re.fullmatch(SHA, binding.get('sha', '')) and re.fullmatch(RUN, binding.get('ci_run_id', '')),
            'operator-restore-binding')
    require(sha_bytes(private_bytes(SCRIPT, 65536, secret=True)) == SCRIPT_SHA,
            'operator-restore-script')
    config.recheck()
    raw = runner.run(['/usr/bin/journalctl', '--no-pager', '--output=json',
        '--output-fields=MESSAGE,_SYSTEMD_UNIT,_SYSTEMD_INVOCATION_ID,_UID,_PID,__REALTIME_TIMESTAMP',
        '_SYSTEMD_INVOCATION_ID=' + INVOCATION], limit=262144)
    matched = []
    try:
        for line in raw.splitlines():
            value = json.loads(line)
            require(isinstance(value, dict), 'operator-restore-journal')
            if value.get('MESSAGE') not in MESSAGES:
                continue
            require(value.get('_SYSTEMD_UNIT') == UNIT and value.get('_SYSTEMD_INVOCATION_ID') == INVOCATION
                    and value.get('_UID') == '0' and re.fullmatch(r'[1-9][0-9]*', value.get('_PID', ''))
                    and re.fullmatch(r'[1-9][0-9]{15}', value.get('__REALTIME_TIMESTAMP', '')),
                    'operator-restore-journal')
            matched.append(value)
    except (UnicodeError, ValueError, TypeError):
        require(False, 'operator-restore-journal')
    require([row['MESSAGE'] for row in matched] == list(MESSAGES)
            and len({row['_PID'] for row in matched}) == 1, 'operator-restore-journal')
    timestamps = [int(row['__REALTIME_TIMESTAMP']) for row in matched]
    require(timestamps == sorted(timestamps), 'operator-restore-journal')
    finished = timestamps[-1] // 1_000_000
    require(type(now) is int and 0 <= now - finished <= config.core['backup_max_age_seconds'],
            'operator-restore-stale')
    status = runner.run(['/usr/bin/systemctl', 'show', UNIT, '-p', 'Result', '-p', 'ExecMainStatus',
                         '-p', 'ActiveState', '--no-pager'], limit=4096)
    require(set(status.decode('ascii').splitlines()) ==
            {'Result=success', 'ExecMainStatus=0', 'ActiveState=inactive'}, 'operator-restore-unit')
    config.recheck()
    record = {'backup_id': BACKUP, 'manifest_sha256': MANIFEST,
              'system_identifier': config.core['backup_identity']['system_identifier'],
              'migration_sha256': MIGRATION_SHA256, 'restore_succeeded': True,
              'recovery_finished': True, 'prisma_migration_applied': True,
              'legacy_sql_compatible': True, 'finished_at': finished,
              'invocation': INVOCATION, 'script_sha256': SCRIPT_SHA}
    return {**record, 'proof_sha256': digest(record)}
