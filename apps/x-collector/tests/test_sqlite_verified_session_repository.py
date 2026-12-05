from __future__ import annotations

import json
import sqlite3

import pytest

from x_collector.domain import XCollectorAuthError
from x_collector.sqlite_verified_session_repository import (
    VerifiedSessionUpdate, has_existing_accounts, read_accounts, replace_verified_sessions,
)


def fixture(tmp_path, count=1):
    from Scweet.repos import AccountsRepo
    path = tmp_path / "TEST-cas.sqlite"
    repo = AccountsRepo(str(path))
    for index in range(count):
        repo.upsert_account({
            "username": f"fixture_{index}", "status": 423,
            "auth_token": f"TEST_ONLY_OLD_{index}", "csrf": "TEST_ONLY_OLD_CSRF",
            "bearer": "TEST_ONLY_BEARER", "cookies_json": {"auth_token": f"TEST_ONLY_OLD_{index}", "ct0": "TEST_ONLY_OLD_CSRF"},
            "cooldown_reason": "locked", "available_til": 123.0,
            "daily_requests": 12, "daily_tweets": 24, "last_reset_date": "2026-12-05",
        })
    return path


def rows(path):
    with sqlite3.connect(path) as connection:
        connection.row_factory = sqlite3.Row
        return [dict(row) for row in connection.execute("SELECT * FROM accounts ORDER BY id")]


def update(snapshot):
    return VerifiedSessionUpdate(snapshot, {
        "auth_token": "TEST_ONLY_NEW", "csrf": "TEST_ONLY_NEW_CSRF",
        "bearer": "TEST_ONLY_BEARER", "cookies_json": json.dumps({
            "auth_token": "TEST_ONLY_NEW", "ct0": "TEST_ONLY_NEW_CSRF",
        }),
    })


def test_cas_rolls_back_first_rotation_when_second_snapshot_changed(tmp_path):
    path = fixture(tmp_path, 2)
    snapshots = read_accounts(path)
    with sqlite3.connect(path) as connection:
        connection.execute("UPDATE accounts SET daily_tweets=25 WHERE username='fixture_1'")
    before = rows(path)
    with pytest.raises(XCollectorAuthError):
        replace_verified_sessions(path, [update(s) for s in snapshots])
    assert rows(path) == before


def test_replacement_preserves_independent_cooldown_counters_and_last_error(tmp_path):
    path = fixture(tmp_path)
    with sqlite3.connect(path) as connection:
        connection.execute("UPDATE accounts SET status=1,cooldown_reason='rate_limit',last_error_code=429")
    before = rows(path)[0]
    replace_verified_sessions(path, [update(read_accounts(path)[0])])
    after = rows(path)[0]
    assert after["auth_token"] == "TEST_ONLY_NEW"
    assert all(after[key] == value for key,value in before.items()
               if key not in {"auth_token", "csrf", "bearer", "cookies_json"})


@pytest.mark.parametrize("sql", [
    "UPDATE accounts SET busy=1",
    "UPDATE accounts SET lease_id='TEST_ONLY_LEASE'",
    "UPDATE accounts SET lease_run_id='TEST_ONLY_RUN'",
    "UPDATE accounts SET status=0",
    "UPDATE accounts SET cooldown_reason='unrecognized'",
    "UPDATE accounts SET last_error_code=429",
])
def test_unknown_state_or_lease_cannot_be_reactivated(tmp_path, sql):
    path = fixture(tmp_path)
    with sqlite3.connect(path) as connection:
        connection.execute(sql)
    before = rows(path)
    with pytest.raises(XCollectorAuthError):
        replace_verified_sessions(path, [update(read_accounts(path)[0])])
    assert rows(path) == before


def test_identity_change_during_verification_cannot_update_another_account(tmp_path):
    path = fixture(tmp_path)
    snapshot = read_accounts(path)[0]
    with sqlite3.connect(path) as connection:
        connection.execute("UPDATE accounts SET username='fixture_other'")
    before = rows(path)
    with pytest.raises(XCollectorAuthError):
        replace_verified_sessions(path, [update(snapshot)])
    assert rows(path) == before


def test_another_account_lease_acquired_after_snapshot_refuses_pool_rotation(tmp_path):
    path = fixture(tmp_path, 2)
    snapshot = read_accounts(path)[0]
    with sqlite3.connect(path) as connection:
        connection.execute("UPDATE accounts SET lease_id='TEST_ONLY_OTHER_LEASE' WHERE username='fixture_1'")
    before = rows(path)
    with pytest.raises(XCollectorAuthError):
        replace_verified_sessions(path, [update(snapshot)])
    assert rows(path) == before


@pytest.mark.parametrize("reader", [read_accounts, has_existing_accounts])
@pytest.mark.parametrize("deny_reads", [False, True])
def test_readonly_connections_rollback_and_close_on_success_and_error(tmp_path, monkeypatch, reader, deny_reads):
    path = fixture(tmp_path)
    before = path.read_bytes()
    connect = sqlite3.connect
    opened, statements = [], []
    def tracked(*args, **kwargs):
        connection = connect(*args, **kwargs)
        opened.append(connection)
        connection.set_trace_callback(statements.append)
        if deny_reads:
            connection.set_authorizer(lambda action, *_: (
                sqlite3.SQLITE_DENY if action == sqlite3.SQLITE_READ else sqlite3.SQLITE_OK
            ))
        return connection
    monkeypatch.setattr(sqlite3, "connect", tracked)
    if deny_reads:
        with pytest.raises(sqlite3.DatabaseError):
            reader(path)
    else:
        assert reader(path)
    assert len(opened) == 1
    assert "BEGIN" in statements and "ROLLBACK" in statements
    assert not any(statement.startswith(("INSERT", "UPDATE", "DELETE", "COMMIT")) for statement in statements)
    with pytest.raises(sqlite3.ProgrammingError, match="closed"):
        opened[0].execute("SELECT 1")
    assert path.read_bytes() == before
