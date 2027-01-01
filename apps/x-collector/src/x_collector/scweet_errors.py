from __future__ import annotations

import re
import sqlite3
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import UUID

from .domain import (
    XCollectorAuthError,
    XCollectorRateLimitError,
    XCollectorUnavailableError,
)
from .ports import Clock


def classify_scweet_error(
    exc: Exception,
    *,
    clock: Clock,
    scweet_db_path: str | None = None,
) -> Exception:
    message = str(exc).lower()
    # The SDK is loaded lazily; an actual SDK exception implies this module is
    # already present. Preserve that contract while using its typed diagnosis.
    scweet_errors = sys.modules.get("Scweet.exceptions")
    auth_error = getattr(scweet_errors, "AuthError", None)

    if (isinstance(auth_error, type) and isinstance(exc, auth_error)) or any(
        token in message for token in ["auth", "cookie", "token", "401"]
    ):
        return XCollectorAuthError("Scweet authentication failed")

    if any(
        token in message
        for token in ["rate", "limit", "cooldown", "daily cap", "429"]
    ):
        now = clock.now()
        reset_at = (
            rate_limit_reset_from_message(str(exc))
            or rate_limit_reset_from_scweet_db(scweet_db_path, now)
            or now + timedelta(minutes=15)
        )
        retry_after_ms = max(
            1,
            int((reset_at - now).total_seconds() * 1000),
        )
        return XCollectorRateLimitError(
            "Scweet rate limit reached",
            retry_after_ms=retry_after_ms,
            reset_at=reset_at,
        )

    return XCollectorUnavailableError("Scweet collection failed")


# X answers code 64 on a search page when the account may log in and browse but is barred
# from search. Credentials stay valid, so Scweet's own 120s cooldown retries it every run.
SEARCH_RESTRICTED_ERROR_CODE = 64
_SEARCH_RESTRICTED_DETAIL = re.compile(rf'"code"\s*:\s*{SEARCH_RESTRICTED_ERROR_CODE}\b')


def scweet_auth_failed_account_ids(exc: Exception) -> frozenset[int]:
    """Use only account IDs attributed to 401/403 by Scweet's typed error."""
    return _attributed_account_ids(exc, restricted_only=False)


def scweet_search_restricted_account_ids(exc: Exception) -> frozenset[int]:
    """Subset of the 401/403 accounts whose answer carries X error code 64."""
    return _attributed_account_ids(exc, restricted_only=True)


def _attributed_account_ids(exc: Exception, *, restricted_only: bool) -> frozenset[int]:
    module = sys.modules.get("Scweet.exceptions")
    auth_error = getattr(module, "AuthError", None)
    if not isinstance(auth_error, type) or not isinstance(exc, auth_error):
        return frozenset()
    diagnostics = getattr(exc, "diagnostics", None)
    events = diagnostics.get("events") if isinstance(diagnostics, dict) else None
    if not isinstance(events, list) or any(not isinstance(event, dict) for event in events):
        return frozenset()
    leases: dict[int, str] = {}
    restricted_ids: set[int] = set()
    for event in events:
        status_code = event.get("status_code")
        if type(status_code) is not int:
            return frozenset()
        if status_code not in (401, 403):
            continue
        restricted = bool(_SEARCH_RESTRICTED_DETAIL.search(str(event.get("detail") or "")))
        account_id, lease_id = event.get("account_id"), event.get("lease_id")
        if (event.get("kind") != "api_request" or type(account_id) is not int
                or account_id <= 0 or not isinstance(lease_id, str) or len(lease_id) != 36):
            return frozenset()
        try:
            if str(UUID(lease_id)) != lease_id:
                return frozenset()
        except ValueError:
            return frozenset()
        if ((account_id in leases and leases[account_id] != lease_id)
                or (lease_id in leases.values() and leases.get(account_id) != lease_id)):
            return frozenset()
        leases[account_id] = lease_id
        if restricted:
            restricted_ids.add(account_id)
    return frozenset(restricted_ids if restricted_only else leases)


def rate_limit_reset_from_message(message: str) -> datetime | None:
    match = re.search(r"\breset=(\d{10,})\b", message)
    if match is None:
        return None

    return datetime.fromtimestamp(int(match.group(1)), UTC)


def rate_limit_reset_from_scweet_db(
    scweet_db_path: str | None,
    now: datetime,
) -> datetime | None:
    if scweet_db_path is None or scweet_db_path == ":memory:":
        return None
    if not Path(scweet_db_path).exists():
        return None

    try:
        with sqlite3.connect(scweet_db_path) as connection:
            row = connection.execute(
                """
                SELECT MAX(available_til)
                FROM accounts
                WHERE cooldown_reason = 'rate_limit'
                  AND available_til IS NOT NULL
                """,
            ).fetchone()
    except sqlite3.Error:
        return None

    value = row[0] if row is not None else None
    if not isinstance(value, (int, float)):
        return None

    reset_at = datetime.fromtimestamp(float(value), UTC)
    if reset_at <= now or reset_at > now + timedelta(hours=24):
        return None

    return reset_at
