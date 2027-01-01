"""Fail-closed baseline installation primitive for the pinned native route.

The installed caller must already hold its inherited fd9 and have loaded the
native closure. This candidate does not install the migration or authorize LOGIN.
"""
import hashlib
import json
import os
from pathlib import Path
import secrets
import stat
import types
import time


def _require(condition, message):
    if not condition:
        raise ValueError(message)


def _source(r, op, path):
    _require(path in op.PINS, 'installer source is not in native pins')
    raw = r.c.public(path, source=True, limit=op.MAX_JSON)
    _require(hashlib.sha256(raw).hexdigest() == op.PINS[path], 'installer source pin changed')
    return raw


def _load_verified_census(r, op, path):
    raw = _source(r, op, path)
    module = types.ModuleType("verified_reddit_oauth_metadata_census")
    module.__file__ = str(path)
    exec(compile(raw, str(path), "exec", dont_inherit=True), module.__dict__)
    return module


def _unique(pairs):
    result = {}
    for key, value in pairs:
        _require(key not in result, 'duplicate Q field')
        result[key] = value
    return result


def _publish(directory_fd, payload, *, name='reddit-oauth-baseline.json'):
    """Publish one complete file without replacement; a crash leaves no accepted partial file."""
    _require(name in {'reddit-oauth-baseline.json', 'reddit-oauth-baseline-pin.candidate.json'},
             'unexpected baseline output name')
    temporary = '.reddit-oauth-baseline-' + secrets.token_hex(16) + '.tmp'
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
    fd = os.open(temporary, flags, 0o600, dir_fd=directory_fd)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        os.link(temporary, name, src_dir_fd=directory_fd, dst_dir_fd=directory_fd,
                follow_symlinks=False)
        os.fsync(directory_fd)
    finally:
        os.unlink(temporary, dir_fd=directory_fd)
        os.fsync(directory_fd)



def _parse_baseline(raw, op, metadata_census):
    value = json.loads(raw.decode('utf8'), object_pairs_hook=_unique,
                       parse_constant=lambda _: (_ for _ in ()).throw(ValueError('nonfinite baseline field')))
    keys = {'version', 'census', 'census_sha256', 'q_sha256', 'census_sql_sha256', 'migration_sha256'}
    _require(type(value) is dict and set(value) == keys and value['version'] == 1
             and type(value['census']) is dict and op.encoded(value) == raw,
             'baseline schema/canonical bytes changed')
    _require(value['q_sha256'] == metadata_census.Q_QUERY_SHA256
             and value['census_sql_sha256'] == metadata_census.CENSUS_SQL_SHA256
             and value['migration_sha256'] == metadata_census.MIGRATION_SHA256
             and value['census_sha256'] == metadata_census._digest(value['census']),
             'baseline source or census pin changed')
    return value


def read_baseline(r, op, metadata_census, *, expected_baseline_sha256):
    """Read the root-custodied baseline under the original inherited fd9."""
    _require(os.geteuid() == 0 and type(r) is op.FixedRoute and r.fd == 9,
             'fixed root route with inherited fd9 required')
    r.lock()
    r.pins()
    r.c.directory(op.STATE)
    path = op.STATE / 'reddit-oauth-baseline.json'
    before = path.lstat()
    _require(stat.S_ISREG(before.st_mode) and before.st_uid == before.st_gid == 0
             and stat.S_IMODE(before.st_mode) == 0o600 and before.st_nlink == 1,
             'baseline file custody changed')
    identity = r.c.identity(before)
    raw = r.c.public(path, limit=op.MAX_JSON)
    _require(identity == r.c.identity(path.lstat()), 'baseline file changed during read')
    result = _parse_baseline(raw, op, metadata_census)
    _require(type(expected_baseline_sha256) is str and len(expected_baseline_sha256) == 64
             and result['census_sha256'] == expected_baseline_sha256, 'independent baseline pin changed')
    r.lock()
    r.pins()
    return result




def read_baseline_pin(r, op):
    """Read the independently pinned capture digest from native source custody."""
    raw = _source(r, op, op.LIB / 'reddit-oauth-baseline-pin.json')
    pin = json.loads(raw.decode('utf8'), object_pairs_hook=_unique,
                     parse_constant=lambda _: (_ for _ in ()).throw(ValueError('nonfinite pin field')))
    _require(type(pin) is dict and set(pin) == {'version', 'census_sha256'} and pin['version'] == 1
             and type(pin['census_sha256']) is str and len(pin['census_sha256']) == 64
             and all(c in '0123456789abcdef' for c in pin['census_sha256'])
             and op.encoded(pin) == raw, 'independent baseline pin malformed')
    return pin['census_sha256']


def receipt_transaction(migration_bytes, census_bytes, baseline, metadata_census):
    """Frame the pinned migration behind a catalog CAS in the same transaction."""
    _require(type(migration_bytes) is bytes and
             hashlib.sha256(migration_bytes).hexdigest() == metadata_census.MIGRATION_SHA256,
             'receipt migration pin changed')
    _require(type(baseline) is dict and baseline.get('receipt') is None,
             'pre-migration baseline required')
    migration = migration_bytes.decode('utf8')
    _require(migration.count('\nBEGIN;\n') == 1 and migration.endswith('\nCOMMIT;\n'),
             'receipt transaction framing changed')
    prefix, body = migration.split('\nBEGIN;\n', 1)
    body = body[:-len('\nCOMMIT;\n')]
    locks, guard = metadata_census.catalog_preopen_cas(census_bytes, baseline)
    return ("BEGIN;\nSET LOCAL lock_timeout = '1s';\n"
            + locks + '\nDO $baseline_cas$ BEGIN ' + guard + ' END $baseline_cas$;\n'
            + prefix + '\n' + body + '\nCOMMIT;\n')



def apply_receipt(r):
    """Apply the pinned receipt migration after native closure and catalog CAS.

    A transport error is uncertain; it is never interpreted as a rollback or a
    license to retry. Dispatch remains disabled until its recovery and the
    post-migration native admission are wired to the same durable baseline.
    """
    import physical_operator_epoch as op
    import partial_recovery_closure as partial

    _require(os.geteuid() == 0 and type(r) is op.FixedRoute and r.fd == 9,
             'fixed root route with inherited fd9 required')
    root = op.LIB
    _require(Path(__file__).resolve() == root / 'native_baseline_installer.py',
             'installer imported outside pinned native profile')
    r.lock()
    r.pins()
    _source(r, op, root / 'native_baseline_installer.py')
    metadata_census = _load_verified_census(r, op, root / 'metadata_census.py')
    census_bytes = _source(r, op, root / 'metadata-census.sql')
    migration = _source(r, op, root / 'receipt-candidate.sql')
    baseline_pin = read_baseline_pin(r, op)
    retained = read_baseline(r, op, metadata_census, expected_baseline_sha256=baseline_pin)
    partial.fresh(r, admission=True)
    _require(read_baseline(r, op, metadata_census, expected_baseline_sha256=baseline_pin) == retained,
             'baseline changed before receipt migration')
    sql = receipt_transaction(migration, census_bytes, retained['census'], metadata_census)
    r.lock()
    r.pins()
    r.deadline = float(time.monotonic()) + 35.0
    _require(r.peer(sql, mutate=True) == '', 'receipt migration result uncertain')
    partial.fresh(r, admission=True)
    r.lock()
    r.pins()
    _require(read_baseline(r, op, metadata_census, expected_baseline_sha256=baseline_pin) == retained,
             'baseline changed after receipt migration')
    return {'status': 'RECEIPT_COMMITTED_NATIVE_CLOSED',
            'baseline_sha256': retained['census_sha256']}


def install_baseline(r):
    """Capture the pre-migration census and publish it in native custody.

    The native source registry must pin this file, metadata_census.py and the SQL
    before this function can run. The existing route invokes it only while fd9 is
    held; this function checks the lock and full native closure around Q. A later
    admission integration must authenticate the retained file and its digest.
    """
    import physical_operator_epoch as op
    import partial_recovery_closure as partial

    _require(os.geteuid() == 0 and type(r) is op.FixedRoute and r.fd == 9,
             'fixed root route with inherited fd9 required')
    root = op.LIB
    _require(Path(__file__).resolve() == root / 'native_baseline_installer.py',
             'installer imported outside pinned native profile')
    r.lock()
    r.pins()
    _source(r, op, root / 'native_baseline_installer.py')
    metadata_census = _load_verified_census(r, op, root / 'metadata_census.py')
    census = _source(r, op, root / 'metadata-census.sql')
    query = r.c.public(partial.base.QUERY, limit=op.MAX_JSON)
    combined = metadata_census.compose_coherent_query(query, census)
    partial.fresh(r, admission=True)
    r.lock()
    result = r.q_peer(combined)
    _require(r.q_owned(result), 'native Q peer ownership uncertain')
    capture = json.loads(result.stdout.decode('utf8'), object_pairs_hook=_unique,
                         parse_constant=lambda _: (_ for _ in ()).throw(ValueError('nonfinite Q field')))
    _require(type(capture) is dict and 'receipt_census' in capture, 'missing census')
    baseline = capture.pop('receipt_census')
    native = partial.base.projection._parse_capture(op.encoded(capture))
    partial._admission_metadata(r, native)
    keys = {'version', 'server_major', 'database', 'database_oid', 'system_identifier',
            'session_user', 'roles', 'memberships', 'definers', 'triggers', 'receipt'}
    _require(type(baseline) is dict and set(baseline) == keys and baseline['version'] == 1
             and baseline['server_major'] in metadata_census.RECEIPT_INVENTORY
             and baseline['receipt'] is None and type(baseline['roles']) is list
             and all(row.get('name') != metadata_census.OWNER for row in baseline['roles']),
             'pre-migration census required')
    partial.fresh(r, admission=True)
    r.lock()
    r.pins()
    payload = op.encoded({'version': 1, 'census': baseline,
                          'census_sha256': metadata_census._digest(baseline),
                          'q_sha256': metadata_census.Q_QUERY_SHA256,
                          'census_sql_sha256': metadata_census.CENSUS_SQL_SHA256,
                          'migration_sha256': metadata_census.MIGRATION_SHA256})
    _require(len(payload) <= op.MAX_JSON, 'baseline exceeds native bound')
    r.c.directory(op.STATE)
    fd = os.open(op.STATE, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        _require(info.st_uid == info.st_gid == 0 and info.st_mode & 0o777 == 0o700,
                 'baseline directory custody changed')
        r.lock()
        _publish(fd, payload)
    finally:
        os.close(fd)
    retained = read_baseline(r, op, metadata_census, expected_baseline_sha256=metadata_census._digest(baseline))
    _require(retained['census_sha256'] == metadata_census._digest(baseline),
             'published baseline does not match capture')
    # Phase one records the candidate digest while the authenticated Q result
    # and fd9 are still held. It has no admission authority until a later
    # reviewed source cascade pins the independently copied bytes.
    pin = op.encoded({'version': 1, 'census_sha256': retained['census_sha256']})
    r.lock()
    r.pins()
    r.c.directory(op.STATE)
    fd = os.open(op.STATE, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        _require(info.st_uid == info.st_gid == 0 and info.st_mode & 0o777 == 0o700,
                 'pin candidate directory custody changed')
        _publish(fd, pin, name='reddit-oauth-baseline-pin.candidate.json')
    finally:
        os.close(fd)
    return retained['census_sha256']
