"""One explicit maintenance invocation for a configured account session."""
from __future__ import annotations

from contextlib import contextmanager
from datetime import UTC, date, datetime, timedelta
import fcntl
import json
import logging
import math
import os
from pathlib import Path
import re
import stat
from typing import Any, Callable, Iterator

from .account_pool import AccountPoolLimits
from .adaptive_account_limits import adapt_account_pool_limits, read_sqlite_account_limit_observations
from .canary_account_inventory import (
    COOKIE_CONTAINER_KEYS, account_candidates, account_identity, has_usable_auth_material,
)
from .config import XCollectorSettings
from .ports import Clock
from .scweet_run_identity import thread_lock_for
from .session_identity_verifier import refused, verify_candidate_identity
from .sqlite_verified_session_repository import (
    VerifiedSessionUpdate, auth_recovery, debit_verification_request, read_accounts, replace_verified_sessions,
    require_idle,
)


MAX_COOKIES_BYTES = 262_144
_HANDLE = re.compile(r"[A-Za-z0-9_]{1,15}\Z")
LOGGER = logging.getLogger(__name__)


def _unique(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise refused()
        result[key] = value
    return result


def _source(path: Path) -> bytes:
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        before = os.fstat(descriptor)
        if not stat.S_ISREG(before.st_mode) or before.st_size > MAX_COOKIES_BYTES:
            raise refused()
        raw = bytearray()
        while len(raw) <= MAX_COOKIES_BYTES:
            chunk = os.read(descriptor, min(4096, MAX_COOKIES_BYTES + 1 - len(raw)))
            if not chunk:
                break
            raw.extend(chunk)
        after, named = os.fstat(descriptor), path.lstat()
        keys = ("st_dev", "st_ino", "st_size", "st_mtime_ns", "st_ctime_ns")
        if (len(raw) != before.st_size or any(
            getattr(before, key) != getattr(after, key)
            or getattr(before, key) != getattr(named, key) for key in keys
        )):
            raise refused()
        return bytes(raw)
    finally:
        os.close(descriptor)


@contextmanager
def _exclusive(path: Path) -> Iterator[Callable[[], None]]:
    key = str(path.resolve())
    local = thread_lock_for(key)
    if not local.acquire(blocking=False):
        raise refused()
    descriptor = None
    try:
        lock_path = Path(key + ".social-monitor-run.lock")
        descriptor = os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        info, named = os.fstat(descriptor), lock_path.lstat()
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
                or info.st_uid != os.geteuid() or info.st_mode & 0o022
                or (info.st_dev, info.st_ino) != (named.st_dev, named.st_ino)):
            raise refused()
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        def validate() -> None:
            current, named = os.fstat(descriptor), lock_path.lstat()
            keys = ("st_dev", "st_ino", "st_mode", "st_uid", "st_nlink")
            if any(getattr(current, key) != getattr(info, key)
                   or getattr(named, key) != getattr(info, key) for key in keys):
                raise refused()
        yield validate
    finally:
        if descriptor is not None:
            os.close(descriptor)
        local.release()


def _decode_cookie_containers(account: dict[str, Any]) -> dict[str, Any]:
    return {key: json.loads(value, object_pairs_hook=_unique)
            if key in COOKIE_CONTAINER_KEYS and isinstance(value, str) else value
            for key, value in account.items()}


def _candidates(raw: bytes) -> dict[str, dict[str, Any]]:
    from Scweet.auth import normalize_account_record

    payload = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique)
    accounts, _, malformed = account_candidates(payload)
    if malformed and isinstance(payload, dict):
        # A single named SDK record may have its cookie map encoded as text.
        accounts, _, malformed = account_candidates(_decode_cookie_containers(payload))
    if malformed or not 1 <= len(accounts) <= 64:
        raise refused()
    result = {}
    for mapping_key, account in accounts:
        if not isinstance(account, dict):
            raise refused()
        account = _decode_cookie_containers(account)
        if not has_usable_auth_material(account):
            raise refused()
        identity = account_identity(account, mapping_key, "")
        if identity is None or not identity.startswith("username:"):
            raise refused()
        username = identity.removeprefix("username:")
        if not _HANDLE.fullmatch(username) or username.casefold() in result:
            raise refused()
        # Proxy/state fields from the input cannot change the verification
        # destination, proxy, budgets, lease or status. SDK normalization is pure.
        source = {key: value for key, value in account.items()
                  if key not in ("proxy", "proxy_json", "status", "available_til")}
        source["username"] = username
        normalized = normalize_account_record(source)
        result[username.casefold()] = {key: normalized.get(key) for key in (
            "username", "auth_token", "csrf", "bearer", "cookies_json",
        )}
    return result


def _session(record: dict[str, Any]) -> dict[str, str] | None:
    """Canonical material that the actual SDK builder will send, including cookies."""
    from Scweet.account_session import DEFAULT_X_BEARER_TOKEN, prepare_account_auth_material

    material, _ = prepare_account_auth_material(record, default_bearer_token=DEFAULT_X_BEARER_TOKEN)
    if material is None:
        return None
    return {
        "auth_token": material.auth_token, "csrf": material.csrf_token,
        "bearer": material.bearer_token,
        "cookies_json": json.dumps(material.cookies, separators=(",", ":"), sort_keys=True),
    }


def _allow_verification(
    old: dict[str, Any], limits: AccountPoolLimits, now: datetime,
) -> tuple[datetime, int]:
    require_idle(old)
    auth_recovery(old)
    if now.tzinfo is None:
        raise refused()
    now = now.astimezone(UTC)
    available = old.get("available_til")
    if available is not None and (
        type(available) not in (int, float) or not math.isfinite(available)
        or available > now.timestamp()
    ):
        raise refused()
    profile = limits.for_username(old["username"])
    reset = old.get("last_reset_date")
    if reset is not None and (not isinstance(reset, str)
            or date.fromisoformat(reset).isoformat() != reset or date.fromisoformat(reset) > now.date()):
        raise refused()
    for name, limit in (("daily_requests", profile.daily_requests),
                        ("daily_tweets", profile.daily_tweets)):
        spent = old.get(name)
        if (type(spent) is not int or spent < 0
                or (reset == now.date().isoformat() and spent >= limit)):
            raise refused()
    return now, profile.daily_requests


def refresh_configured_session(
    settings: XCollectorSettings, limits: AccountPoolLimits, clock: Clock, username: str,
) -> bool:
    """Return whether the explicitly selected account was updated.

    Called only by the one-shot operator, never by service startup. Unchanged
    healthy material is idempotent; stale auth can be revalidated here only
    after its existing cooldown and limits permit this explicit invocation.
    """
    if (not _HANDLE.fullmatch(username) or not settings.scweet_cookies_file
            or settings.scweet_db_path == ":memory:"):
        raise refused()
    path = Path(settings.scweet_db_path).absolute()
    if not path.exists():
        raise refused()
    try:
        with _exclusive(path) as validate_lock:
            snapshots = read_accounts(path)
            if not snapshots:
                raise refused()
            rows = {}
            for snapshot in snapshots:
                name = snapshot.fields.get("username")
                if not isinstance(name, str) or not name:
                    raise refused()
                if name.casefold() in rows:
                    raise refused()
                rows[name.casefold()] = snapshot
            source_path = Path(settings.scweet_cookies_file)
            raw = _source(source_path)
            candidates = _candidates(raw)
            target = username.casefold()
            if target not in rows or target not in candidates:
                raise refused()
            snapshot, candidate = rows[target], candidates[target]
            old = snapshot.fields
            candidate_session = _session(candidate)
            if candidate_session is None:
                raise refused()
            recovering = auth_recovery(old)
            for observed in snapshots:
                require_idle(observed.fields)
            if candidate_session == _session(old) and not recovering:
                return False
            candidate["username"] = old["username"]
            verification = dict(candidate, **candidate_session, proxy_json=old.get("proxy_json"))
            def validate_custody() -> None:
                if _source(source_path) != raw:
                    raise refused()
                validate_lock()
            debit_day = None
            def before_request() -> None:
                nonlocal snapshot, debit_day
                now = clock.now()
                if now.tzinfo is None:
                    raise refused()
                now = now.astimezone(UTC)
                # The whole transfer is bounded to ten seconds. Do not admit
                # an attempt whose send window straddles UTC daily rollover.
                if (now + timedelta(seconds=10)).date() != now.date():
                    raise refused()
                effective = limits
                if settings.scweet_adaptive_budget_enabled:
                    effective = adapt_account_pool_limits(limits, read_sqlite_account_limit_observations(
                        str(path), now, strict=True,
                    ))
                now, request_limit = _allow_verification(snapshot.fields, effective, now)
                snapshot = debit_verification_request(
                    path, snapshot, now=now, request_limit=request_limit,
                    validate_custody=validate_custody,
                )
                debit_day = now.date()
            def before_send() -> None:
                sent = clock.now()
                if sent.tzinfo is None or sent.astimezone(UTC).date() != debit_day:
                    raise refused()
            verify_candidate_identity(
                verification, before_request=before_request, before_send=before_send,
                proxy=settings.scweet_proxy,
            )
            updates = [VerifiedSessionUpdate(snapshot, candidate_session)]
            replace_verified_sessions(path, updates, validate_custody=validate_custody)
            LOGGER.info("Verified X session maintenance completed accounts=1")
            return True
    except Exception:
        raise refused() from None
