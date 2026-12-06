"""Narrow, compare-and-swap replacement of verified Scweet account sessions."""
from __future__ import annotations

import math
import re
import sqlite3
from dataclasses import dataclass, field
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any, Callable

from .session_identity_verifier import refused


@dataclass(frozen=True)
class AccountSnapshot:
    path_identity: tuple[int, int]
    fields: dict[str, Any] = field(repr=False)


@dataclass(frozen=True)
class VerifiedSessionUpdate:
    snapshot: AccountSnapshot
    auth: dict[str, str] = field(repr=False)


def database_identity(path: Path) -> tuple[int, int]:
    info = path.lstat()
    if path.is_symlink() or not path.is_file():
        raise refused()
    return info.st_dev, info.st_ino


def has_existing_accounts(path: Path) -> bool:
    """Startup metadata only: never read a candidate or perform auth HTTP."""
    if not path.exists():
        if path.is_symlink():
            raise refused()
        return False
    # Ordinary SDK startup accepts a configured alias. Maintenance continues
    # to use database_identity(path), which refuses symlinks independently.
    target = path.resolve(strict=True)
    identity = database_identity(target)
    connection = sqlite3.connect(target.as_uri() + "?mode=ro", uri=True, timeout=1)
    try:
        connection.execute("PRAGMA query_only=ON")
        connection.execute("PRAGMA trusted_schema=OFF")
        connection.execute("BEGIN")
        table = connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='accounts'",
        ).fetchone()
        present = table is not None and connection.execute("SELECT 1 FROM accounts LIMIT 1").fetchone() is not None
        if path.resolve(strict=True) != target or database_identity(target) != identity:
            raise refused()
        return present
    finally:
        try:
            connection.rollback()
        finally:
            connection.close()


def read_accounts(path: Path) -> list[AccountSnapshot]:
    identity = database_identity(path)
    connection = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=1)
    try:
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA query_only=ON")
        connection.execute("PRAGMA trusted_schema=OFF")
        connection.execute("BEGIN")
        if connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='accounts'",
        ).fetchone() is None:
            return []
        rows = connection.execute("SELECT * FROM accounts LIMIT 1001").fetchall()
    finally:
        try:
            connection.rollback()
        finally:
            connection.close()
    if len(rows) > 1000 or database_identity(path) != identity:
        raise refused()
    return [AccountSnapshot(identity, dict(row)) for row in rows]


def require_idle(fields: dict[str, Any]) -> None:
    if fields.get("busy") not in (False, 0) or fields.get("lease_id") is not None:
        raise refused()
    if any(fields.get(name) is not None for name in (
        "lease_run_id", "lease_worker_id", "lease_acquired_at", "lease_expires_at",
    )):
        raise refused()


def auth_recovery(fields: dict[str, Any]) -> bool:
    status, reason = fields.get("status"), fields.get("cooldown_reason")
    if ((status == 423 or reason == "auth_failed")
            and fields.get("last_error_code") not in (None, 401, 403, 423)):
        raise refused()
    if status == 423:
        if reason != "locked":
            raise refused()
        return True
    if reason == "auth_failed":
        if status not in (1, 401, 403):
            raise refused()
        return True
    if status != 1:
        raise refused()
    return False


def _require_idle_pool(connection: sqlite3.Connection) -> None:
    if connection.execute(
        "SELECT 1 FROM accounts WHERE busy IS NOT 0 OR lease_id IS NOT NULL "
        "OR lease_run_id IS NOT NULL OR lease_worker_id IS NOT NULL "
        "OR lease_acquired_at IS NOT NULL OR lease_expires_at IS NOT NULL LIMIT 1",
    ).fetchone() is not None:
        raise refused()


def _compare_and_swap(
    connection: sqlite3.Connection, old: dict[str, Any], fields: dict[str, Any],
) -> None:
    if (not old or len(old) > 64 or "id" not in old or "username" not in old
            or any(not re.fullmatch(r"[a-z_]+", key) for key in old)):
        raise refused()
    if any(type(value) is float and not math.isfinite(value) for value in old.values()):
        raise refused()
    assignments = ",".join('"' + key + '"=?' for key in fields)
    predicate = " AND ".join('"' + key + '" IS ?' for key in old)
    cursor = connection.execute(
        "UPDATE accounts SET " + assignments + " WHERE " + predicate,
        (*fields.values(), *old.values()),
    )
    if cursor.rowcount != 1:
        raise refused()


def debit_verification_request(
    path: Path, snapshot: AccountSnapshot, *, now: datetime, request_limit: int,
    validate_custody: Callable[[], None],
) -> AccountSnapshot:
    """Commit one attempted request before send; no refund on an unknown outcome."""
    old = snapshot.fields
    require_idle(old)
    auth_recovery(old)
    if now.tzinfo is None or type(request_limit) is not int or request_limit < 1:
        raise refused()
    today = now.astimezone(UTC).date()
    reset = old.get("last_reset_date")
    if reset is not None and (type(reset) is not str
            or date.fromisoformat(reset).isoformat() != reset or date.fromisoformat(reset) > today):
        raise refused()
    if any(type(old.get(name)) is not int or old[name] < 0 for name in ("daily_requests", "daily_tweets")):
        raise refused()
    requests = old["daily_requests"] if reset == today.isoformat() else 0
    if requests >= request_limit:
        raise refused()
    fields = {"daily_requests": requests + 1}
    if reset != today.isoformat():
        # Match the native UTC daily rollover, never carry yesterday's tweets
        # into today's budget or let repeated attempts keep an obsolete date.
        fields.update(daily_tweets=0, last_reset_date=today.isoformat())
    identity = database_identity(path)
    if snapshot.path_identity != identity:
        raise refused()
    connection = sqlite3.connect(path.as_uri() + "?mode=rw", uri=True, timeout=1)
    try:
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA trusted_schema=OFF")
        connection.execute("BEGIN IMMEDIATE")
        if database_identity(path) != identity:
            raise refused()
        _require_idle_pool(connection)
        _compare_and_swap(connection, old, fields)
        current = connection.execute("SELECT * FROM accounts WHERE id=?", (old["id"],)).fetchone()
        if current is None or database_identity(path) != identity:
            raise refused()
        validate_custody()
        connection.commit()
        return AccountSnapshot(identity, dict(current))
    except Exception:
        connection.rollback()
        raise refused() from None
    finally:
        connection.close()


def replace_verified_sessions(
    path: Path, updates: list[VerifiedSessionUpdate],
    *, validate_custody: Callable[[], None] | None = None,
) -> None:
    if not updates:
        return
    identity = database_identity(path)
    connection = sqlite3.connect(path.as_uri() + "?mode=rw", uri=True, timeout=1)
    try:
        connection.execute("PRAGMA trusted_schema=OFF")
        connection.execute("BEGIN IMMEDIATE")
        if database_identity(path) != identity:
            raise refused()
        _require_idle_pool(connection)
        for update in updates:
            old = update.snapshot.fields
            if update.snapshot.path_identity != identity:
                raise refused()
            require_idle(old)
            recover = auth_recovery(old)
            fields = dict(update.auth)
            if set(fields) != {"auth_token", "csrf", "bearer", "cookies_json"}:
                raise refused()
            if recover:
                fields.update(status=1, available_til=None, cooldown_reason=None, last_error_code=None)
            # Every observed field participates: changes to usage, lease, auth,
            # status or identity while verification was in flight cause refusal.
            _compare_and_swap(connection, old, fields)
        if database_identity(path) != identity:
            raise refused()
        if validate_custody is not None:
            validate_custody()
        connection.commit()
    except Exception:
        connection.rollback()
        raise refused() from None
    finally:
        connection.close()
