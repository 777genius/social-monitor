"""Fail-closed baseline installation primitive for the pinned native route.

The installed caller must already hold its inherited fd9 and have loaded the
native closure. This candidate does not install the migration or authorize LOGIN.
"""
import ast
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



def _read_custodied_at(directory_fd, entry, maximum, allowed_links):
    """Read a bounded file by descriptor, including a known pending link."""
    fd = os.open(entry, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory_fd)
    try:
        first = os.fstat(fd)
        _require(stat.S_ISREG(first.st_mode) and first.st_uid == os.geteuid() and first.st_gid == os.getegid()
                 and stat.S_IMODE(first.st_mode) == 0o600 and first.st_nlink in allowed_links
                 and 0 <= first.st_size <= maximum, 'baseline publication custody changed')
        data = bytearray()
        while len(data) <= maximum:
            chunk = os.read(fd, maximum + 1 - len(data))
            if not chunk:
                break
            data.extend(chunk)
        last = os.fstat(fd)
        named = os.stat(entry, dir_fd=directory_fd, follow_symlinks=False)
        identity = lambda info: (info.st_dev, info.st_ino, info.st_mode, info.st_uid, info.st_gid,
                                 info.st_nlink, info.st_size, info.st_mtime_ns, info.st_ctime_ns)
        _require(identity(first) == identity(last) == identity(named) and len(data) == first.st_size,
                 'baseline publication rebound')
        return first, bytes(data)
    finally:
        os.close(fd)


def _publish(directory_fd, payload, *, name='reddit-oauth-baseline.json'):
    """Publish or resume one durable baseline artifact without replacement."""
    _require(name in {'reddit-oauth-baseline.json', 'reddit-oauth-baseline-pin.candidate.json'}
             and type(payload) is bytes, 'unexpected baseline output')
    temporary = '.' + name + '.pending'
    def exists(entry):
        try:
            os.stat(entry, dir_fd=directory_fd, follow_symlinks=False)
            return True
        except FileNotFoundError:
            return False
    def read_checked(entry, links):
        return _read_custodied_at(directory_fd, entry, len(payload), {links})
    if exists(name):
        if exists(temporary):
            pending_info, pending = read_checked(temporary, 2)
            final_info, final = read_checked(name, 2)
            _require((pending_info.st_dev, pending_info.st_ino) == (final_info.st_dev, final_info.st_ino)
                     and pending == final == payload, 'unrelated pending baseline')
            os.unlink(temporary, dir_fd=directory_fd)
            os.fsync(directory_fd)
        _, current = read_checked(name, 1)
        if current != payload:
            raise FileExistsError('baseline artifact already differs')
        return
    if exists(temporary):
        _, pending = read_checked(temporary, 1)
        _require(payload.startswith(pending), 'unrelated pending baseline')
        os.unlink(temporary, dir_fd=directory_fd)
        os.fsync(directory_fd)
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory_fd)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, 'wb', closefd=False) as stream:
            stream.write(payload)
            stream.flush()
            os.fsync(fd)
    finally:
        os.close(fd)
    os.link(temporary, name, src_dir_fd=directory_fd, dst_dir_fd=directory_fd, follow_symlinks=False)
    os.unlink(temporary, dir_fd=directory_fd)
    os.fsync(directory_fd)



def _parse_baseline(raw, op, metadata_census):
    value = json.loads(raw.decode('utf8'), object_pairs_hook=_unique,
                       parse_constant=lambda _: (_ for _ in ()).throw(ValueError('nonfinite baseline field')))
    keys = {'version', 'census', 'census_sha256', 'q_sha256', 'census_sql_sha256', 'migration_sha256'}
    _require(type(value) is dict and set(value) == keys and type(value['version']) is int and value['version'] == 1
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
    _require(type(pin) is dict and set(pin) == {'version', 'census_sha256'} and type(pin['version']) is int and pin['version'] == 1
             and type(pin['census_sha256']) is str and len(pin['census_sha256']) == 64
             and all(c in '0123456789abcdef' for c in pin['census_sha256'])
             and op.encoded(pin) == raw, 'independent baseline pin malformed')
    return pin['census_sha256']



def render_pin_transition(physical_bytes, stage_bytes, pin_bytes, op):
    """Render a two-hash stage and its pinned physical successor.

    The caller authenticates all inputs and owns publication under fd9. Both
    possible physical images remain accepted while the transition is installed.
    """
    _require(all(type(x) is bytes for x in (physical_bytes, stage_bytes, pin_bytes)), 'source bytes required')
    pin = json.loads(pin_bytes.decode('utf8'), object_pairs_hook=_unique)
    _require(type(pin) is dict and set(pin) == {'version', 'census_sha256'} and type(pin['version']) is int and pin['version'] == 1
             and type(pin['census_sha256']) is str and len(pin['census_sha256']) == 64
             and all(c in '0123456789abcdef' for c in pin['census_sha256'])
             and op.encoded(pin) == pin_bytes, 'candidate pin malformed')
    text = physical_bytes.decode('utf8')
    stage = stage_bytes.decode('utf8')
    prefix = "    LIB / 'reddit-oauth-baseline-pin.json': '"
    line = prefix + hashlib.sha256(pin_bytes).hexdigest() + "',\n"
    _require(text.count('PINS = {\n') == 1, 'physical registry anchor changed')
    if prefix in text:
        _require(text.count(line) == 1 and text.count(prefix) == 1, 'installed pin differs')
        old_physical = text.replace(line, '', 1)
        new_physical = text
    else:
        old_physical = text
        new_physical = text.replace('PINS = {\n', 'PINS = {\n' + line, 1)
    old_sha = hashlib.sha256(old_physical.encode()).hexdigest()
    new_sha = hashlib.sha256(new_physical.encode()).hexdigest()
    tree = ast.parse(stage)
    nodes = [n for n in tree.body if isinstance(n, ast.Assign) and len(n.targets) == 1
             and isinstance(n.targets[0], ast.Name) and n.targets[0].id == 'SOURCES']
    _require(len(nodes) == 1 and ast.literal_eval(nodes[0].value).get('physical_operator_epoch') == old_sha,
             'stage physical predecessor changed')
    needle = '        safe_source(before, bytes(raw), pin)\n'
    block = ("        # BEGIN REDDIT OAUTH BASELINE PIN TRANSITION\n"
             "        if path == LIB / 'physical_operator_epoch.py':\n"
             "            actual_pin = hashlib.sha256(raw).hexdigest()\n"
             "            need(pin == SOURCES['physical_operator_epoch'] and actual_pin in (pin, '" + new_sha + "'),\n"
             "                 'physical transition source changed')\n"
             "            pin = actual_pin\n"
             "        # END REDDIT OAUTH BASELINE PIN TRANSITION\n" + needle)
    if '# BEGIN REDDIT OAUTH BASELINE PIN TRANSITION' in stage:
        _require(stage.count(block) == 1, 'installed transition changed')
        new_stage = stage
    else:
        _require(stage.count(needle) == 1 and '# END REDDIT OAUTH BASELINE PIN TRANSITION' not in stage,
                 'stage source anchor changed')
        new_stage = stage.replace(needle, block, 1)
    ast.parse(new_physical)
    ast.parse(new_stage)
    _require(len(new_physical.splitlines()) <= 1000 and len(new_stage.splitlines()) <= 1000,
             'native source exceeds line cap')
    return old_physical.encode(), new_physical.encode(), new_stage.encode()



def _replace_fixed(r, path, before, after):
    """Durably replace one custodied source, refusing a changed predecessor."""
    import physical_operator_epoch as op
    limit = op.MAX_JSON
    _require(r.c.public(path, source=True, limit=limit) == before, 'source predecessor changed')
    info = path.lstat()
    _require(stat.S_ISREG(info.st_mode) and info.st_uid == info.st_gid == 0 and
             info.st_nlink == 1 and not info.st_mode & 0o022, 'source file custody changed')
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    temporary = '.reddit-oauth-transition-' + secrets.token_hex(16) + '.tmp'
    try:
        parent = os.fstat(directory)
        named = path.parent.lstat()
        _require(parent.st_uid == parent.st_gid == 0 and not parent.st_mode & 0o022 and
                 (parent.st_dev, parent.st_ino) == (named.st_dev, named.st_ino), 'source directory rebound')
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                     stat.S_IMODE(info.st_mode), dir_fd=directory)
        try:
            os.fchmod(fd, stat.S_IMODE(info.st_mode))
            with os.fdopen(fd, 'wb', closefd=False) as stream:
                stream.write(after)
                stream.flush()
                os.fsync(fd)
        finally:
            os.close(fd)
        _require(r.c.public(path, source=True, limit=limit) == before, 'source changed before publication')
        os.replace(temporary, path.name, src_dir_fd=directory, dst_dir_fd=directory)
        os.fsync(directory)
    finally:
        try:
            os.unlink(temporary, dir_fd=directory)
        except FileNotFoundError:
            pass
        os.close(directory)
    _require(r.c.public(path, source=True, limit=limit) == after, 'published source changed')


def _publish_fixed_pin(r, path, raw):
    """Publish or recover one pin, including interruption around link/unlink."""
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    temporary = '.reddit-oauth-baseline-pin.pending'
    def read_checked(name, links):
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        try:
            first = os.fstat(fd)
            _require(stat.S_ISREG(first.st_mode) and first.st_uid == first.st_gid == 0 and
                     stat.S_IMODE(first.st_mode) == 0o600 and first.st_nlink == links and
                     0 <= first.st_size <= len(raw), 'pin publication custody changed')
            data = bytearray()
            while len(data) <= len(raw):
                chunk = os.read(fd, len(raw) + 1 - len(data))
                if not chunk:
                    break
                data.extend(chunk)
            last = os.fstat(fd)
            named = os.stat(name, dir_fd=directory, follow_symlinks=False)
            key = lambda info: (info.st_dev, info.st_ino, info.st_mode, info.st_uid,
                                info.st_gid, info.st_nlink, info.st_size, info.st_mtime_ns, info.st_ctime_ns)
            _require(key(first) == key(last) == key(named) and len(data) == first.st_size,
                     'pin publication rebound')
            return first, bytes(data)
        finally:
            os.close(fd)
    try:
        info, named = os.fstat(directory), path.parent.lstat()
        _require(info.st_uid == info.st_gid == 0 and not info.st_mode & 0o022 and
                 (info.st_dev, info.st_ino) == (named.st_dev, named.st_ino), 'pin directory rebound')
        exists = lambda name: os.path.lexists(path.parent / name)
        if exists(path.name):
            if exists(temporary):
                pending_info, pending = read_checked(temporary, 2)
                target_info, target = read_checked(path.name, 2)
                _require((pending_info.st_dev, pending_info.st_ino) == (target_info.st_dev, target_info.st_ino)
                         and pending == target == raw, 'unrelated pending pin')
                os.unlink(temporary, dir_fd=directory)
                os.fsync(directory)
            _, existing = read_checked(path.name, 1)
            _require(existing == raw, 'existing pin differs')
        else:
            if exists(temporary):
                _, pending = read_checked(temporary, 1)
                _require(raw.startswith(pending), 'unrelated pending pin')
                os.unlink(temporary, dir_fd=directory)
                os.fsync(directory)
            fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
            try:
                os.fchmod(fd, 0o600)
                with os.fdopen(fd, 'wb', closefd=False) as stream:
                    stream.write(raw)
                    stream.flush()
                    os.fsync(fd)
            finally:
                os.close(fd)
            os.link(temporary, path.name, src_dir_fd=directory, dst_dir_fd=directory, follow_symlinks=False)
            os.unlink(temporary, dir_fd=directory)
            os.fsync(directory)
    finally:
        os.close(directory)
    _require(r.c.public(path, source=True) == raw, 'published pin changed')


def publish_pin_transition(r):
    """Publish pin, two-image stage, then physical source under native fd9.

    Every rename is separately fsynced before the next one. A restart can
    repeat the same operation against either accepted physical predecessor.
    Caller must use the exact pinned stage; no caller-selected paths are used.
    """
    import physical_operator_epoch as op
    import partial_recovery_closure as partial

    _require(os.geteuid() == 0 and type(r) is op.FixedRoute and r.fd == 9,
             'fixed root route with inherited fd9 required')
    _require(Path(__file__).resolve() == op.LIB / 'native_baseline_installer.py',
             'installer imported outside pinned native profile')
    r.lock()
    r.pins()
    _source(r, op, op.LIB / 'native_baseline_installer.py')
    metadata = _load_verified_census(r, op, op.LIB / 'metadata_census.py')
    census_sql = _source(r, op, op.LIB / 'metadata-census.sql')
    candidate = r.c.public(op.STATE / 'reddit-oauth-baseline-pin.candidate.json', limit=op.MAX_JSON)
    pin = json.loads(candidate.decode('utf8'), object_pairs_hook=_unique)
    _require(type(pin) is dict and set(pin) == {'version', 'census_sha256'} and
             type(pin['version']) is int and pin['version'] == 1 and
             type(pin['census_sha256']) is str and len(pin['census_sha256']) == 64 and
             all(c in '0123456789abcdef' for c in pin['census_sha256']) and
             op.encoded(pin) == candidate, 'pin candidate changed')
    retained = read_baseline(r, op, metadata, expected_baseline_sha256=pin['census_sha256'])
    _, _, window, _ = partial.fresh(r, admission=True)
    query = r.c.public(partial.base.QUERY, limit=op.MAX_JSON)
    combined = metadata.compose_coherent_query(query, census_sql)
    invocation = r.q_peer(combined)
    _require(r.q_owned(invocation), 'native Q peer ownership uncertain')
    merged = json.loads(invocation.stdout.decode('utf8'), object_pairs_hook=_unique,
                        parse_constant=lambda _: (_ for _ in ()).throw(ValueError('nonfinite Q field')))
    _require(type(merged) is dict and type(merged.get('receipt_census')) is dict, 'receipt census absent')
    census = merged.pop('receipt_census')
    capture = partial.base.projection._parse_capture(op.encoded(merged))
    partial._admission_metadata(r, capture)
    identity = {'version': 1, 'server_major': 18, 'database': capture['identity']['database'],
                'database_oid': capture['identity']['database_oid'],
                'system_identifier': capture['identity']['system_identifier'], 'session_user': 'postgres'}
    binding = {'oid': window['collector_oid'], 'valid_until': window['collector_valid_until'],
               'observed_epoch': window['now_epoch']}
    metadata.verify_unmigrated_census(retained['census'], census,
        expected_baseline_sha256=pin['census_sha256'], expected_identity=identity, collector_binding=binding)
    _require(read_baseline(r, op, metadata, expected_baseline_sha256=pin['census_sha256']) == retained,
             'baseline changed across Q')
    r.lock()
    r.pins()
    stage_path = Path('/usr/local/sbin/social-monitor-posts-current-authority-stage')
    physical_path = op.LIB / 'physical_operator_epoch.py'
    stage = r.c.public(stage_path, source=True, limit=op.MAX_JSON)
    physical = r.c.public(physical_path, source=True, limit=op.MAX_JSON)
    tree = ast.parse(stage.decode('utf8'))
    assignments = [n for n in tree.body if isinstance(n, ast.Assign) and len(n.targets) == 1
                   and isinstance(n.targets[0], ast.Name) and n.targets[0].id == 'SOURCES']
    _require(len(assignments) == 1, 'stage source inventory changed')
    sources = ast.literal_eval(assignments[0].value)
    _require(sources.get('native_baseline_installer') == op.PINS[op.LIB / 'native_baseline_installer.py'] and
             sources.get('partial_recovery_closure') == op.PINS[op.LIB / 'partial_recovery_closure.py'] and
             sources.get('current_profile_admission') == op.PINS[op.LIB / 'current_profile_admission.py'],
             'stage and native source pins differ')
    old, new, transition = render_pin_transition(physical, stage, candidate, op)
    pin_path = op.LIB / 'reddit-oauth-baseline-pin.json'
    _publish_fixed_pin(r, pin_path, candidate)
    r.lock()
    if stage != transition:
        _replace_fixed(r, stage_path, stage, transition)
    r.lock()
    if physical != new:
        _replace_fixed(r, physical_path, old, new)
    r.lock()
    # The independently launched stage re-imports all installed sources under
    # fd9 and must prove the ordinary closed native admission before success.
    receipt = r.f.admission()
    _require(type(receipt) is dict and receipt.get('new_oid') == r.expected['guard']['collector_oid'],
             'successor admission uncertain')
    return {'status': 'REDDIT_OAUTH_BASELINE_PINNED', 'census_sha256': pin['census_sha256']}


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
    return ("BEGIN READ WRITE;\nSET LOCAL lock_timeout = '1s';\n"
            + locks + '\nDO $baseline_cas$ BEGIN ' + guard + ' END $baseline_cas$;\n'
            + prefix + '\n' + body + '\nCOMMIT;\n')



def apply_receipt(r):
    """Apply the pinned receipt migration after native closure and catalog CAS.

    A transport error is uncertain; a later invocation accepts only an exact
    migrated census authenticated by the pinned native admission, without
    replaying the transaction. Unqualified native dispatch remains closed.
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
    census = getattr(r, '_reddit_oauth_census', None)
    _require(type(census) is dict and 'receipt' in census, 'native receipt census unavailable')
    if census['receipt'] is not None:
        # fresh() already authenticated the exact migrated census against the
        # pinned baseline. A lost COMMIT acknowledgement never causes a replay.
        r.lock()
        r.pins()
        return {'status': 'RECEIPT_COMMITTED_NATIVE_CLOSED',
                'baseline_sha256': retained['census_sha256']}
    sql = receipt_transaction(migration, census_bytes, census, metadata_census)
    r.lock()
    r.pins()
    r.deadline = float(time.monotonic()) + 35.0
    _require(r.peer(sql, mutate=True) == '', 'receipt migration result uncertain')
    partial.fresh(r, admission=True)
    census = getattr(r, '_reddit_oauth_census', None)
    _require(type(census) is dict and census.get('receipt') is not None,
             'committed receipt not proven by native census')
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
    _, _, window, _ = partial.fresh(r, admission=True)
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
        if os.path.lexists(op.STATE / 'reddit-oauth-baseline.json'):
            _, prior_raw = _read_custodied_at(fd, 'reddit-oauth-baseline.json', op.MAX_JSON, {1, 2})
            prior = _parse_baseline(prior_raw, op, metadata_census)
            identity = {'version': 1, 'server_major': 18, 'database': native['identity']['database'],
                        'database_oid': native['identity']['database_oid'],
                        'system_identifier': native['identity']['system_identifier'], 'session_user': 'postgres'}
            binding = {'oid': window['collector_oid'], 'valid_until': window['collector_valid_until'],
                       'observed_epoch': window['now_epoch']}
            metadata_census.verify_unmigrated_census(prior['census'], baseline,
                expected_baseline_sha256=prior['census_sha256'], expected_identity=identity,
                collector_binding=binding)
            baseline, payload = prior['census'], prior_raw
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
