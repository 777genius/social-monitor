from __future__ import annotations

import json
import sqlite3
from datetime import UTC, datetime

import pytest

from x_collector.domain import XCollectorAuthError
from x_collector.sqlite_verified_session_repository import (
    VerifiedSessionUpdate, debit_verification_request, has_existing_accounts, read_accounts, replace_verified_sessions,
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


def test_cas_rolls_back_first_rotation_when_second_snapshot_changed(tmp_path, monkeypatch):
    import x_collector.sqlite_verified_session_repository as repository
    path = fixture(tmp_path, 2)
    by_name = {snapshot.fields["username"]: snapshot for snapshot in read_accounts(path)}
    snapshots = [by_name["fixture_0"], by_name["fixture_1"]]
    with sqlite3.connect(path) as connection:
        connection.execute("UPDATE accounts SET daily_tweets=25 WHERE username='fixture_1'")
    before = rows(path)
    outcomes = []
    compare_and_swap = repository._compare_and_swap
    def observed_cas(connection, old, fields):
        try:
            compare_and_swap(connection, old, fields)
        except XCollectorAuthError:
            outcomes.append((old["username"], "refused"))
            raise
        outcomes.append((old["username"], "written"))
    monkeypatch.setattr(repository, "_compare_and_swap", observed_cas)
    with pytest.raises(XCollectorAuthError):
        replace_verified_sessions(path, [update(s) for s in snapshots])
    assert outcomes == [("fixture_0", "written"), ("fixture_1", "refused")]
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


def test_committed_debit_requires_the_post_debit_snapshot_for_auth_cas(tmp_path):
    path = fixture(tmp_path)
    original = read_accounts(path)[0]
    debited = debit_verification_request(
        path, original, now=datetime(2026, 12, 5, 16, tzinfo=UTC), request_limit=13,
        validate_custody=lambda: None,
    )
    assert rows(path)[0] == {**original.fields, "daily_requests": 13}
    with pytest.raises(XCollectorAuthError):
        replace_verified_sessions(path, [update(original)])
    replace_verified_sessions(path, [update(debited)])
    after = rows(path)[0]
    assert after["daily_requests"] == 13 and after["daily_tweets"] == original.fields["daily_tweets"]
    assert after["auth_token"] == "TEST_ONLY_NEW" and after["status"] == 1


@pytest.mark.parametrize("sql", [
    "UPDATE accounts SET daily_requests=daily_requests+1 WHERE username='fixture_0'",
    "UPDATE accounts SET lease_id='TEST_ONLY_OTHER_LEASE' WHERE username='fixture_1'",
])
def test_debit_refuses_changed_usage_or_pool_lease_without_lost_update(tmp_path, sql):
    path = fixture(tmp_path, 2)
    original = read_accounts(path)[0]
    with sqlite3.connect(path) as connection:
        connection.execute(sql)
    before = rows(path)
    with pytest.raises(XCollectorAuthError):
        debit_verification_request(
            path, original, now=datetime(2026, 12, 5, 16, tzinfo=UTC), request_limit=30,
            validate_custody=lambda: None,
        )
    assert rows(path) == before


def test_failed_custody_rolls_back_debit_before_any_request(tmp_path):
    path = fixture(tmp_path)
    original = read_accounts(path)[0]
    def changed_source():
        raise XCollectorAuthError("TEST_ONLY_CHANGED_SOURCE")
    with pytest.raises(XCollectorAuthError):
        debit_verification_request(
            path, original, now=datetime(2026, 12, 5, 16, tzinfo=UTC), request_limit=30,
            validate_custody=changed_source,
        )
    assert rows(path)[0] == original.fields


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
