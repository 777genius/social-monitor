"""Durable source-scoped intent ledger. Native fencing is a separate mandatory port.

This module is not wired to production. It never launches a process, opens a
credential, changes a database role or establishes isolation by itself.
"""
from contextlib import contextmanager
from dataclasses import asdict, dataclass
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import uuid
from typing import Protocol

PROVIDERS = frozenset(('github-trending-page', 'hacker-news', 'rss', 'reddit', 'x-twitter', 'telegram'))
ACTIVE = ('INTENT', 'RUNNING', 'UNKNOWN')
TERMINAL = ('COMPLETED', 'PARTIAL', 'FAILED')


class Refused(ValueError):
    pass


def need(condition, code):
    if not condition:
        raise Refused(code)


def canonical_uuid(value):
    try:
        return type(value) is str and str(uuid.UUID(value)) == value
    except (ValueError, AttributeError):
        return False


@dataclass(frozen=True)
class Scope:
    tenant: str
    workspace: str
    binding: str
    provider: str
    window_start: int
    window_end: int

    def __post_init__(self):
        need(all(canonical_uuid(x) for x in (self.tenant, self.workspace, self.binding)), 'scope-identity')
        need(type(self.provider) is str and self.provider in PROVIDERS, 'scope-provider')
        need(type(self.window_start) is int and type(self.window_end) is int
             and 0 <= self.window_start < self.window_end <= self.window_start + 86400,
             'scope-window')

    @property
    def source_key(self):
        return self.tenant, self.workspace, self.binding

    def encode(self):
        return json.dumps(asdict(self), sort_keys=True, separators=(',', ':'))


@dataclass(frozen=True)
class Authority:
    # Both values must be independently observed by a native authority adapter;
    # these labels alone never prove a database grant or a live cgroup.
    role_oid: int
    cgroup: str
    generation: str

    def __post_init__(self):
        need(type(self.role_oid) is int and 0 < self.role_oid <= 4294967295, 'authority-role')
        need(type(self.cgroup) is str and re.fullmatch(r'[a-z0-9][a-z0-9_.@-]{0,127}', self.cgroup),
             'authority-cgroup')
        need(canonical_uuid(self.generation), 'authority-generation')

    def encode(self):
        return json.dumps(asdict(self), sort_keys=True, separators=(',', ':'))


class NativeGuard(Protocol):
    # Adapters must inspect live authority and scope; a label or digest alone is
    # not proof that an OS process or PostgreSQL role is confined.
    def candidate(self, attempt_id: str, scope: Scope, authority: Authority) -> bool: ...
    def pair(self, old_id: str, old_scope: Scope, old_authority: Authority,
             new_id: str, new_scope: Scope, new_authority: Authority) -> bool: ...
    def terminal(self, attempt_id: str, scope: Scope, authority: Authority,
                 outcome: str, evidence: str) -> bool: ...


SCHEMA = '''
CREATE TABLE attempts (
  id TEXT PRIMARY KEY, scope TEXT NOT NULL, tenant TEXT NOT NULL, workspace TEXT NOT NULL,
  binding TEXT NOT NULL, window_start INTEGER NOT NULL, window_end INTEGER NOT NULL,
  authority TEXT NOT NULL, state TEXT NOT NULL, terminal_evidence TEXT,
  UNIQUE(tenant, workspace, binding, window_start, window_end));
'''


class SourceAttemptLedger:
    """Serialize intent transitions without equating expiry with writer closure.

    ``guard`` is a fail-closed native verification port. ``candidate`` must
    prove the proposed authority is actually restricted to its scope. ``pair``
    must prove either that an older authority is physically contained or both
    sides are independently confined. ``terminal`` must verify exact terminal
    evidence and physical closure. The caller must revalidate before any native
    OPEN; a row in this ledger is never permission to write.
    """
    def __init__(self, root, *, owner_uid=0):
        self.root = Path(root)
        for parent in (self.root, *self.root.parents):
            info = parent.lstat()
            need(stat.S_ISDIR(info.st_mode) and info.st_uid in (0, owner_uid)
                 and not info.st_mode & 0o022, 'ledger-directory-custody')
        need(stat.S_IMODE(self.root.lstat().st_mode) == 0o700, 'ledger-directory-private')
        self.path = self.root / 'source-attempts.sqlite'
        self.anchor = self.root / 'source-attempts.anchor'
        self.owner_uid = owner_uid
        self.initialized = False
        anchor_created = self.initialize_anchor()
        self.anchor_identity, self.anchor_id = self.read_anchor()
        created = False
        if anchor_created:
            try:
                fd = os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            except FileExistsError as error:
                raise Refused('ledger-database-unexpected') from error
            os.close(fd)
            created = True
        else:
            need(os.path.lexists(self.path), 'ledger-database-missing')
        before = self.path.lstat()
        need(stat.S_ISREG(before.st_mode) and before.st_uid == owner_uid and before.st_nlink == 1
             and stat.S_IMODE(before.st_mode) == 0o600, 'ledger-file-custody')
        self.identity = (before.st_dev, before.st_ino)
        self.db = sqlite3.connect(self.path, timeout=5, isolation_level=None)
        try:
            self.db.row_factory = sqlite3.Row
            self.db.execute('PRAGMA synchronous=FULL')
            self.db.execute('PRAGMA journal_mode=DELETE')
            self.db.execute('PRAGMA trusted_schema=OFF')
            with self.transaction():
                version = self.db.execute('PRAGMA user_version').fetchone()[0]
                need(version in (0, 2), 'ledger-version')
                if version == 0:
                    # An existing empty file may be a truncated ledger with
                    # lost UNKNOWN attempts; never silently initialize it.
                    need(created, 'ledger-existing-uninitialized')
                    self.db.execute('CREATE TABLE ledger_identity (id TEXT NOT NULL PRIMARY KEY)')
                    self.db.execute(SCHEMA)
                    self.db.execute('INSERT INTO ledger_identity(id) VALUES(?)', (self.anchor_id,))
                    self.db.execute('PRAGMA user_version=2')
                else:
                    self.check_database_identity()
            fd = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
            self.initialized = True
        except BaseException:
            self.db.close()
            raise

    def close(self):
        self.db.close()

    def initialize_anchor(self):
        if os.path.lexists(self.anchor):
            return False
        need(not os.path.lexists(self.path), 'ledger-anchor-missing')
        try:
            fd = os.open(self.anchor, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        except FileExistsError as error:
            raise Refused('ledger-initialization-in-progress') from error
        try:
            data = (str(uuid.uuid4()) + '\n').encode('ascii')
            need(os.write(fd, data) == len(data), 'ledger-anchor-write')
            os.fsync(fd)
        finally:
            os.close(fd)
        directory = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
        return True

    def read_anchor(self):
        try:
            fd = os.open(self.anchor, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
            try:
                info = os.fstat(fd)
                need(stat.S_ISREG(info.st_mode) and info.st_uid == self.owner_uid and info.st_nlink == 1
                     and stat.S_IMODE(info.st_mode) == 0o600, 'ledger-anchor-custody')
                data = os.read(fd, 128)
            finally:
                os.close(fd)
            value = data.decode('ascii')
            need(value.endswith('\n') and canonical_uuid(value[:-1]), 'ledger-anchor-custody')
            return (info.st_dev, info.st_ino), value[:-1]
        except (OSError, UnicodeError) as error:
            raise Refused('ledger-anchor-custody') from error

    def check_database_identity(self):
        try:
            rows = self.db.execute('SELECT id FROM ledger_identity').fetchall()
        except sqlite3.DatabaseError as error:
            raise Refused('ledger-identity-invalid') from error
        need(len(rows) == 1 and rows[0][0] == self.anchor_id, 'ledger-identity-mismatch')

    def custody(self):
        need(self.read_anchor() == (self.anchor_identity, self.anchor_id), 'ledger-anchor-replaced')
        info = self.path.lstat()
        need((info.st_dev, info.st_ino) == self.identity and stat.S_ISREG(info.st_mode)
             and info.st_uid == self.owner_uid and info.st_nlink == 1
             and stat.S_IMODE(info.st_mode) == 0o600, 'ledger-file-replaced')
        if self.initialized:
            self.check_database_identity()

    @contextmanager
    def transaction(self):
        self.custody()
        self.db.execute('BEGIN IMMEDIATE')
        try:
            yield
            self.custody()
            self.db.execute('COMMIT')
        except BaseException:
            if self.db.in_transaction:
                self.db.execute('ROLLBACK')
            raise

    def validate_row(self, row):
        try:
            value = dict(row)
            scope = Scope(**json.loads(value['scope']))
            authority = Authority(**json.loads(value['authority']))
            need(canonical_uuid(value['id']) and value['scope'] == scope.encode()
                 and value['authority'] == authority.encode()
                 and (value['tenant'], value['workspace'], value['binding']) == scope.source_key
                 and (value['window_start'], value['window_end']) == (scope.window_start, scope.window_end)
                 and value['state'] in (*ACTIVE, *TERMINAL), 'ledger-row-corrupt')
            evidence = value['terminal_evidence']
            need((value['state'] in ACTIVE and evidence is None) or
                 (value['state'] in TERMINAL and type(evidence) is str
                  and re.fullmatch(r'[0-9a-f]{64}', evidence)), 'ledger-row-corrupt')
            return value, scope, authority
        except (ValueError, TypeError, KeyError, AttributeError) as error:
            raise Refused('ledger-row-corrupt') from error

    def get(self, attempt_id):
        self.custody()
        row = self.db.execute('SELECT * FROM attempts WHERE id=?', (attempt_id,)).fetchone()
        need(row is not None, 'attempt-missing')
        return self.validate_row(row)[0]

    def all_validated(self):
        # This initial implementation deliberately validates every retained row:
        # malformed state must not disappear from an indexed active-only query.
        # Production integration needs a bounded, independently checked archive.
        return [self.validate_row(row) for row in self.db.execute('SELECT * FROM attempts')]

    def validate_independence(self, attempt_id: str, scope: Scope, authority: Authority, guard: NativeGuard):
        need(guard.candidate(attempt_id, scope, authority) is True, 'candidate-not-confined')
        previous = self.all_validated()
        for row, old_scope, old_authority in previous:
            if row['id'] == attempt_id or row['state'] not in ACTIVE:
                continue
            need(old_scope.source_key != scope.source_key, 'source-has-unresolved-attempt')
            need(old_authority.role_oid != authority.role_oid
                 and old_authority.cgroup != authority.cgroup
                 and old_authority.generation != authority.generation, 'shared-authority')
            need(guard.pair(row['id'], old_scope, old_authority,
                            attempt_id, scope, authority) is True,
                 'independent-authority-unproven')

    def create_intent(self, attempt_id: str, scope: Scope, authority: Authority, guard: NativeGuard):
        need(canonical_uuid(attempt_id) and isinstance(scope, Scope) and isinstance(authority, Authority),
             'intent-shape')
        with self.transaction():
            rows = self.all_validated()
            need(not any(old_scope.source_key == scope.source_key and
                         old_scope.window_start < scope.window_end and old_scope.window_end > scope.window_start
                         for _, old_scope, _ in rows), 'source-window-already-attempted')
            # Native evidence is observed twice; the actual authority opener must
            # independently revalidate again at its own effect boundary.
            self.validate_independence(attempt_id, scope, authority, guard)
            self.validate_independence(attempt_id, scope, authority, guard)
            try:
                self.db.execute('INSERT INTO attempts(id,scope,tenant,workspace,binding,window_start,window_end,authority,state) '
                                'VALUES(?,?,?,?,?,?,?,?,?)',
                                (attempt_id, scope.encode(), scope.tenant, scope.workspace, scope.binding,
                                 scope.window_start, scope.window_end, authority.encode(), 'INTENT'))
            except sqlite3.IntegrityError as error:
                raise Refused('duplicate-attempt-or-window') from error
            return self.get(attempt_id)

    def mark_running(self, attempt_id: str, guard: NativeGuard):
        with self.transaction():
            row = self.get(attempt_id)
            need(row['state'] == 'INTENT', 'not-intent')
            scope, authority = Scope(**json.loads(row['scope'])), Authority(**json.loads(row['authority']))
            self.validate_independence(attempt_id, scope, authority, guard)
            self.validate_independence(attempt_id, scope, authority, guard)
            self.db.execute("UPDATE attempts SET state='RUNNING' WHERE id=?", (attempt_id,))
            return self.get(attempt_id)

    def mark_unknown(self, attempt_id):
        with self.transaction():
            row = self.get(attempt_id)
            need(row['state'] in ('INTENT', 'RUNNING', 'UNKNOWN'), 'not-active')
            self.db.execute("UPDATE attempts SET state='UNKNOWN' WHERE id=?", (attempt_id,))
            return self.get(attempt_id)

    def finish(self, attempt_id: str, outcome: str, evidence: str, guard: NativeGuard):
        need(outcome in TERMINAL and type(evidence) is str and re.fullmatch(r'[0-9a-f]{64}', evidence),
             'terminal-shape')
        with self.transaction():
            row = self.get(attempt_id)
            need(row['state'] in ACTIVE, 'not-active')
            scope, authority = Scope(**json.loads(row['scope'])), Authority(**json.loads(row['authority']))
            need(guard.terminal(attempt_id, scope, authority, outcome, evidence) is True, 'terminal-unproven')
            need(guard.terminal(attempt_id, scope, authority, outcome, evidence) is True, 'terminal-changed')
            self.db.execute('UPDATE attempts SET state=?,terminal_evidence=? WHERE id=?',
                            (outcome, evidence, attempt_id))
            return self.get(attempt_id)
