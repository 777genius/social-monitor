"""Closed diagnostic context for a failed observation, never release authority."""
import json
from contract import Denied, canonical

SCHEMA = 'social-monitor-operator-denial-v1'
GENERIC = 'operator-denied'
VERBS = frozenset(('preflight', 'postgres-identity', 'database', 'backup', 'probe',
    'release-evidence', 'frontend-authority', 'backend-release-evidence',
    'cohort-frontend-authority', 'cohort-backend-release-evidence',
    'migration-restore-proof', 'worker-capability', 'worker-drain', 'worker-probe',
    'cohort-worker-probe-v1', 'x-release-evidence'))
# Deliberately small diagnostic vocabulary. Other typed refusals stay generic.
CODES = frozenset((GENERIC, 'operator-command-status', 'operator-command-deadline',
    'operator-command-output', 'operator-command-failed', 'operator-not-current-main',
    'operator-ci-run', 'operator-ci-job', 'operator-ci-incomplete-jobs', 'operator-reviewed-delta',
    'operator-package-build-contract',
    'operator-package-delta', 'github-auth-binding', 'github-auth-expired',
    'github-auth-lease', 'github-auth-invalid', 'operator-history-binding',
    'operator-history-visibility', 'operator-database-identity-role',
    'operator-info-time', 'operator-info-identity', 'operator-info-no-full',
    'operator-info-backup', 'operator-backup-config-changed',
    'operator-manifest-checksum', 'operator-closure', 'operator-input-changed'))


def context(verb, code):
    if isinstance(verb, str) and verb in VERBS and isinstance(code, str) and code in CODES:
        return {'verb': verb, 'code': code}
    return None


def failure(verb, error):
    """Never stringify exception messages, causes, subprocess stderr or argv."""
    if not isinstance(verb, str) or verb not in VERBS:
        return b''
    code = error.args[0] if type(error) is Denied and len(error.args) == 1 else GENERIC
    detail = context(verb, code) or context(verb, GENERIC)
    return canonical({'schema': SCHEMA, **detail}) + b'\n'


def unique(pairs):
    value = {}
    for key, item in pairs:
        if key in value:
            raise ValueError()
        value[key] = item
    return value


class AdapterDenied(Denied):
    def __init__(self, detail):
        super().__init__('host-adapter-failed')
        self.adapter_failure = detail


def from_response(verb, status, raw):
    """Old/malformed/unallowlisted responses retain the legacy generic denial."""
    detail = None
    if status == 1 and type(raw) is bytes and len(raw) <= 4096:
        try:
            value = json.loads(raw, object_pairs_hook=unique)
            if (type(value) is dict and set(value) == {'schema', 'verb', 'code'}
                    and value['schema'] == SCHEMA and value['verb'] == verb):
                detail = context(verb, value['code'])
        except (ValueError, TypeError, RecursionError):
            pass
    return AdapterDenied(detail) if detail is not None else Denied('host-adapter-failed')


def host_failure(error):
    # Revalidate even our private exception's context at the public boundary.
    value = {'denied': 'host-adapter-failed'}
    detail = getattr(error, 'adapter_failure', None)
    if type(error) is AdapterDenied and type(detail) is dict and set(detail) == {'verb', 'code'}:
        checked = context(detail['verb'], detail['code'])
        if checked is not None:
            value['adapter_failure'] = checked
    return value
