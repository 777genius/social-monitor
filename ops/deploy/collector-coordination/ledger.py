"""Private durable scheduling ledger; native admission alone grants write authority."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import sqlite3
import stat

from policy import Tick, canonical, need, next_source, sha, validate_owner

SCHEMA = '''
CREATE TABLE IF NOT EXISTS tickets (
 id TEXT PRIMARY KEY, invocation TEXT NOT NULL, source TEXT NOT NULL,
 scheduled INTEGER NOT NULL, deadline INTEGER NOT NULL, release TEXT NOT NULL,
 state TEXT NOT NULL, owner TEXT, claim TEXT, attempt TEXT, binding TEXT,
 receipt TEXT, reason TEXT, UNIQUE(invocation,source));
CREATE TABLE IF NOT EXISTS events (
 sequence INTEGER PRIMARY KEY AUTOINCREMENT, ticket TEXT NOT NULL,
 state TEXT NOT NULL, at INTEGER NOT NULL, evidence TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY,value TEXT NOT NULL);
'''


class Ledger:
    def __init__(self, root, *, owner_uid=0):
        self.root = Path(root)
        need(stat.S_IMODE(self.root.lstat().st_mode) == 0o700, 'queue-directory-private')
        for parent in (self.root, *self.root.parents):
            info = parent.lstat()
            need(stat.S_ISDIR(info.st_mode) and info.st_uid in (0, owner_uid) and not info.st_mode & 0o022,
                 'queue-directory-custody')
        self.path = self.root / 'collector-queue.sqlite'
        try:
            fd = os.open(self.path, os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            os.close(fd)
        except FileExistsError:
            pass
        before = self.path.lstat()
        need(stat.S_ISREG(before.st_mode) and before.st_uid == owner_uid and before.st_nlink == 1
             and stat.S_IMODE(before.st_mode) == 0o600, 'queue-file-custody')
        self.identity, self.owner_uid = (before.st_dev, before.st_ino), owner_uid
        self.db = sqlite3.connect(self.path, timeout=5, isolation_level=None)
        self.db.row_factory = sqlite3.Row
        self.db.execute('PRAGMA synchronous=FULL')
        self.db.execute('PRAGMA journal_mode=DELETE')
        self.db.execute('PRAGMA trusted_schema=OFF')
        need(self.db.execute('PRAGMA user_version').fetchone()[0] in (0, 1), 'queue-schema-version')
        self.db.executescript(SCHEMA)
        self.db.execute('PRAGMA user_version=1')
        self._custody()
        directory = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:os.fsync(directory)
        finally:os.close(directory)

    def close(self):
        self.db.close()

    def _custody(self):
        info = self.path.lstat()
        need((info.st_dev, info.st_ino) == self.identity and stat.S_ISREG(info.st_mode)
             and info.st_uid == self.owner_uid and info.st_nlink == 1
             and stat.S_IMODE(info.st_mode) == 0o600, 'queue-file-replaced')

    @contextmanager
    def transaction(self):
        self._custody()
        self.db.execute('BEGIN IMMEDIATE')
        try:
            yield
            self._custody()
            self.db.execute('COMMIT')
        except BaseException:
            self.db.execute('ROLLBACK')
            raise

    def _event(self, ticket, state, now, evidence):
        need(type(now) is int and now >= 0, 'observation-time')
        self.db.execute('INSERT INTO events(ticket,state,at,evidence) VALUES(?,?,?,?)',
                        (ticket, state, now, canonical(evidence)))

    def get(self, ticket):
        self._custody()
        row = self.db.execute('SELECT * FROM tickets WHERE id=?', (ticket,)).fetchone()
        need(row is not None, 'ticket-not-found')
        return dict(row)

    def enqueue(self, tick, now):
        need(isinstance(tick, Tick) and tick.scheduled_at <= now, 'tick-not-due')
        with self.transaction():
            prior = self.db.execute('SELECT * FROM tickets WHERE invocation=? AND source=?',
                                    (tick.invocation, tick.source)).fetchone()
            if prior:
                if prior['id'] != tick.identity:
                    self.db.execute("UPDATE tickets SET state='UNKNOWN',reason='duplicate-trigger-conflict' WHERE id=?", (prior['id'],))
                    self._event(prior['id'], 'UNKNOWN', now, {'reason': 'duplicate-trigger-conflict'})
                return self.get(prior['id'])
            state = 'NO_EFFECTS' if now >= tick.deadline else 'QUEUED'
            reason = 'expired-before-enqueue' if state == 'NO_EFFECTS' else 'awaiting-native-admission'
            self.db.execute('INSERT INTO tickets(id,invocation,source,scheduled,deadline,release,state,reason) VALUES(?,?,?,?,?,?,?,?)',
                            (tick.identity, tick.invocation, tick.source, tick.scheduled_at, tick.deadline,
                             tick.release_sha256, state, reason))
            self._event(tick.identity, state, now, {'reason': reason})
            return self.get(tick.identity)

    def claim(self, owner, source, now, native_lock, required_seconds, release_sha256):
        import re
        need(type(release_sha256) is str and re.fullmatch(r'[0-9a-f]{64}', release_sha256), 'claim-release-shape')
        validate_owner(owner);need(native_lock() is True, 'native-lock-not-verified')
        need(type(required_seconds) is int and required_seconds > 0, 'native-phase-budget')
        allowed = {'social-monitor-posts-auto-current.service': ('main',),
                   'social-monitor-telegram-channel.service': ('hiaimediaen',),
                   'social-monitor-telegram-extra.service': ('machinelearningresearchnews', 'tldrtech')}
        need(source in allowed[owner['unit']], 'executor-source-isolation')
        with self.transaction():
            if self.db.execute("SELECT id FROM tickets WHERE state IN ('CLAIMED','LAUNCH_INTENT','RUNNING','UNKNOWN') LIMIT 1").fetchone():
                return None
            expired = self.db.execute("SELECT id FROM tickets WHERE state='QUEUED' AND deadline<=?", (now,)).fetchall()
            for row in expired:
                self.db.execute("UPDATE tickets SET state='NO_EFFECTS',reason='expired-before-claim' WHERE id=?", (row['id'],))
                self._event(row['id'], 'NO_EFFECTS', now, {'reason': 'expired-before-claim'})
            stale = self.db.execute("SELECT id FROM tickets WHERE state='QUEUED' AND source=? AND release!=?",
                                    (source, release_sha256)).fetchall()
            for item in stale:
                self.db.execute("UPDATE tickets SET state='NO_EFFECTS',reason='release-changed-before-claim' WHERE id=?", (item['id'],))
                self._event(item['id'], 'NO_EFFECTS', now, {'reason': 'release-changed-before-claim'})
            row = self.db.execute("SELECT * FROM tickets WHERE state='QUEUED' AND source=? ORDER BY scheduled,id LIMIT 1", (source,)).fetchone()
            if row is None:return None
            reason = None
            if source != 'main':
                ready = [r[0] for r in self.db.execute("SELECT DISTINCT source FROM tickets WHERE state='QUEUED' AND source!='main'")]
                previous = self.db.execute("SELECT value FROM metadata WHERE key='last-telegram-source'").fetchone()
                if next_source(ready, previous[0] if previous else None) != source:reason = 'fairness-turn'
            if now + required_seconds > owner['deadline']:reason = 'executor-deadline'
            if now + required_seconds > row['deadline']:reason = 'request-deadline'
            if reason:
                self.db.execute('UPDATE tickets SET reason=? WHERE id=?', (reason, row['id']))
                self._event(row['id'], 'SAFELY_DEFERRED', now, {'reason': reason})
                return None
            claim = sha({'ticket': row['id'], 'owner': owner})
            self.db.execute("UPDATE tickets SET state='CLAIMED',owner=?,claim=?,reason=NULL WHERE id=?", (canonical(owner), claim, row['id']))
            if source != 'main':
                self.db.execute("INSERT INTO metadata(key,value) VALUES('last-telegram-source',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (source,))
            self._event(row['id'], 'CLAIMED', now, {'claim': claim})
            need(native_lock() is True, 'native-lock-not-verified')
            return self.get(row['id'])

    def launch_intent(self, ticket, claim, owner, now, native_lock):
        validate_owner(owner);need(native_lock() is True, 'native-lock-not-verified')
        with self.transaction():
            row = self.get(ticket)
            need(row['state'] == 'CLAIMED' and row['claim'] == claim and row['owner'] == canonical(owner)
                 and now < min(row['deadline'], owner['deadline']), 'launch-claim-not-current')
            self.db.execute("UPDATE tickets SET state='LAUNCH_INTENT' WHERE id=?", (ticket,))
            self._event(ticket, 'LAUNCH_INTENT', now, {'claim': claim})
            need(native_lock() is True, 'native-lock-not-verified')

    def cancel(self, ticket, now):
        with self.transaction():
            row = self.get(ticket)
            need(row['state'] not in ('COMPLETED', 'PARTIAL', 'DEFERRED', 'NO_EFFECTS'), 'ticket-already-terminal')
            state = 'NO_EFFECTS' if row['state'] == 'QUEUED' else 'UNKNOWN'
            self.db.execute('UPDATE tickets SET state=?,reason=? WHERE id=?', (state, 'cancelled', ticket))
            self._event(ticket, state, now, {'reason': 'cancelled'})

    def recover_owner(self, ticket, now, exact_owner_dead, native_lock):
        need(native_lock() is True, 'native-lock-not-verified')
        with self.transaction():
            row = self.get(ticket)
            need(row['state'] in ('CLAIMED', 'LAUNCH_INTENT', 'RUNNING', 'UNKNOWN') and row['owner'] is not None,
                 'recovery-state')
            need(exact_owner_dead(json.loads(row['owner'])) is True, 'owner-not-proven-dead')
            state = ('QUEUED' if now < row['deadline'] else 'NO_EFFECTS') if row['state'] == 'CLAIMED' else 'UNKNOWN'
            self.db.execute('UPDATE tickets SET state=?,reason=? WHERE id=?', (state, 'dead-owner-observed', ticket))
            self._event(ticket, state, now, {'claim': row['claim']})
            need(native_lock() is True, 'native-lock-not-verified')
            return state

    def defer(self, ticket, now, reason):
        need(reason in ('native-busy', 'native-unknown', 'fairness-turn', 'main-window'), 'deferral-reason')
        with self.transaction():
            row = self.get(ticket)
            need(row['state'] == 'QUEUED', 'deferral-after-claim')
            self.db.execute('UPDATE tickets SET reason=? WHERE id=?', (reason, ticket))
            self._event(ticket, 'SAFELY_DEFERRED', now, {'reason': reason})

    def bind_attempt(self, ticket, claim, owner, attempt, started_sha256, artifact, now, native_lock):
        from binding import attempt_binding
        validate_owner(owner);need(native_lock() is True, 'native-lock-not-verified')
        with self.transaction():
            row = self.get(ticket)
            need(row['state'] == 'LAUNCH_INTENT' and row['claim'] == claim and row['owner'] == canonical(owner)
                 and now < min(row['deadline'], owner['deadline']), 'attempt-claim-not-current')
            need(not self.db.execute('SELECT id FROM tickets WHERE attempt=?', (attempt,)).fetchone(), 'attempt-already-bound')
            bound = attempt_binding(row, attempt, started_sha256, artifact)
            self.db.execute("UPDATE tickets SET state='RUNNING',attempt=?,binding=? WHERE id=?", (attempt, canonical(bound), ticket))
            self._event(ticket, 'RUNNING', now, {'binding_sha256': sha(bound)})
            need(native_lock() is True, 'native-lock-not-verified')
            return bound

    def verify_open(self, binding, now, native_lock):
        need(native_lock() is True, 'native-lock-not-verified')
        with self.transaction():
            row = self.get(binding['ticket'])
            need(row['state'] == 'RUNNING' and row['binding'] == canonical(binding)
                 and now < min(row['deadline'], json.loads(row['owner'])['deadline']), 'native-open-binding-not-current')
            need(native_lock() is True, 'native-lock-not-verified')
            return True

    def finish(self, ticket, claim, receipt, now, native_terminal_verified):
        from binding import terminal
        with self.transaction():
            row = self.get(ticket)
            need(row['state'] == 'RUNNING' and row['claim'] == claim, 'terminal-claim-not-current')
            try:
                state = terminal(json.loads(row['binding']), receipt, now)
                need(row['scheduled'] <= receipt['completed_at'] <= row['deadline'], 'terminal-outside-tick-deadline')
                need(native_terminal_verified(json.loads(row['binding']), receipt) is True, 'native-terminal-not-verified')
                need(native_terminal_verified(json.loads(row['binding']), receipt) is True, 'native-terminal-not-verified')
            except Exception:
                state = 'UNKNOWN'
            try:receipt_hash = sha(receipt)
            except (TypeError, ValueError):receipt_hash = None
            retained = receipt if state != 'UNKNOWN' else {'unverified_receipt_sha256': receipt_hash}
            self.db.execute('UPDATE tickets SET state=?,receipt=?,reason=? WHERE id=?',
                            (state, canonical(retained), 'terminal-unverified' if state == 'UNKNOWN' else None, ticket))
            self._event(ticket, state, now, {'receipt_sha256': receipt_hash})
            return state

    def legacy_unknown(self, tick, evidence_sha256, now):
        import re
        need(isinstance(tick, Tick) and re.fullmatch(r'[0-9a-f]{64}', evidence_sha256), 'legacy-evidence-shape')
        self.enqueue(tick, now)
        with self.transaction():
            row = self.db.execute('SELECT id FROM tickets WHERE invocation=? AND source=?',
                                  (tick.invocation, tick.source)).fetchone()
            self.db.execute("UPDATE tickets SET state='UNKNOWN',reason='legacy-unknown-no-replay' WHERE id=?", (row['id'],))
            self._event(row['id'], 'UNKNOWN', now, {'retained_evidence_sha256': evidence_sha256})

    def reconcile_terminal(self, ticket, receipt, now, exact_owner_dead, native_lock, native_terminal_verified):
        """Close retained exact native evidence, never launch/requeue an intent.

        This operation has no implicit caller: native supported reconciliation
        must supply real closure/file validators under fd9. Legacy UNKNOWN with
        no immutable scheduler binding is deliberately outside this operation.
        """
        from binding import terminal
        need(native_lock() is True, 'native-lock-not-verified')
        with self.transaction():
            row = self.get(ticket)
            need(row['state'] in ('RUNNING', 'UNKNOWN') and row['binding'] is not None
                 and row['owner'] is not None and row['attempt'] is not None, 'reconcile-retained-binding-required')
            need(row['reason'] in (None, 'cancelled', 'dead-owner-observed', 'terminal-unverified'),
                 'reconcile-legacy-or-contradictory-unknown')
            owner = json.loads(row['owner']);binding = json.loads(row['binding'])
            need(exact_owner_dead(owner) is True, 'owner-not-proven-dead')
            state = terminal(binding, receipt, now)
            need(row['scheduled'] <= receipt['completed_at'] < min(row['deadline'], owner['deadline']),
                 'reconciled-terminal-outside-deadline')
            need(native_terminal_verified(binding, receipt) is True
                 and native_terminal_verified(binding, receipt) is True, 'native-terminal-not-verified')
            need(native_lock() is True and exact_owner_dead(owner) is True, 'reconcile-owner-lock-changed')
            self.db.execute('UPDATE tickets SET state=?,receipt=?,reason=? WHERE id=?',
                            (state, canonical(receipt), 'exact-native-terminal-reconciled', ticket))
            self._event(ticket, state, now, {'receipt_sha256': sha(receipt), 'reconciled': True})
            return state

    def backup(self, destination):
        """SQLite consistent snapshot; never copy a live database/WAL file."""
        destination = Path(destination)
        need(destination.parent == self.root and not destination.exists(), 'backup-path-or-existing')
        self._custody()
        fd = os.open(destination, os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        try:
            target = sqlite3.connect(destination)
            try:self.db.backup(target)
            finally:target.close()
            os.fsync(fd)
        finally:os.close(fd)
        self._custody()
        directory = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:os.fsync(directory)
        finally:os.close(directory)
