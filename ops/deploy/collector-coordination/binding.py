"""Exact native attempt linkage; hashes never replace native validation."""
import datetime as dt
import json
import re
from policy import need, sha, validate_owner

ATTEMPT = r'[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'
BINDING_KEYS = {'version', 'ticket', 'invocation', 'source', 'release_sha256', 'claim', 'attempt', 'started_sha256', 'artifact', 'executor'}
TERMINAL_KEYS = {'version', 'binding_sha256', 'attempt', 'started_sha256', 'artifact', 'artifact_sha256',
                 'state_sha256', 'native_proof_sha256', 'status', 'completed_at'}


def attempt_binding(ticket, attempt, started_sha256, artifact):
    need(re.fullmatch(ATTEMPT, attempt), 'attempt-shape')
    need(re.fullmatch(r'[0-9a-f]{64}', started_sha256), 'started-state-digest')
    need(type(artifact) is str and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,239}', artifact), 'artifact-name')
    stamp = dt.datetime.strptime(attempt.split('-', 1)[0], '%Y%m%dT%H%M%SZ').replace(tzinfo=dt.timezone.utc)
    need(ticket['source'] != 'main' or int(stamp.timestamp()) // 14400 == ticket['scheduled'] // 14400,
         'main-attempt-outside-trigger-slot')
    prefix = 'collection' if ticket['source'] == 'main' else 'telegram-' + ticket['source']
    expected = f'{prefix}-{stamp:%Y%m%d}-{stamp.hour // 4 * 4:02d}-{attempt.split(chr(45), 1)[1]}'
    need(artifact == expected, 'artifact-source-attempt-binding')
    executor = json.loads(ticket['owner']);validate_owner(executor)
    return {'version': 1, 'ticket': ticket['id'], 'invocation': ticket['invocation'], 'source': ticket['source'],
            'release_sha256': ticket['release'], 'claim': ticket['claim'], 'attempt': attempt,
            'started_sha256': started_sha256, 'artifact': artifact, 'executor': executor}


def terminal(binding, receipt, now):
    need(type(binding) is dict and set(binding) == BINDING_KEYS, 'attempt-binding-shape')
    need(type(receipt) is dict and set(receipt) == TERMINAL_KEYS and type(receipt['version']) is int
         and receipt['version'] == 1, 'terminal-shape')
    need(receipt['binding_sha256'] == sha(binding) and receipt['attempt'] == binding['attempt']
         and receipt['started_sha256'] == binding['started_sha256'] and receipt['artifact'] == binding['artifact'],
         'terminal-attempt-linkage')
    for name in ('artifact_sha256', 'state_sha256', 'native_proof_sha256'):
        need(type(receipt[name]) is str and re.fullmatch(r'[0-9a-f]{64}', receipt[name]), 'terminal-digest-shape')
    need(type(receipt['completed_at']) is int and int(dt.datetime.strptime(binding['attempt'].split('-', 1)[0], '%Y%m%dT%H%M%SZ').replace(tzinfo=dt.timezone.utc).timestamp()) <= receipt['completed_at'] <= now, 'terminal-time')
    need(receipt['status'] in ('COMPLETED', 'PARTIAL', 'DEFERRED'), 'terminal-status')
    return receipt['status']
