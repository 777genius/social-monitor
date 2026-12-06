"""Confirmed review risks at the real SQLite / installed SDK boundary; no network."""
from contextlib import contextmanager
from datetime import UTC, datetime
import json
from pathlib import Path
import sqlite3

import pytest

from test_verified_session_provisioning import Clock, refresh, row, setup
from x_collector.config import XCollectorSettings
from x_collector.domain import XCollectorAuthError
from x_collector.session_refresh import main


def settings_for(path, source, **overrides):
    return XCollectorSettings.from_env({
        "X_COLLECTOR_SCWEET_DB_PATH": str(path),
        "X_COLLECTOR_SCWEET_COOKIES_FILE": str(source),
        **overrides,
    })


def test_observation_sql_failure_refuses_before_debit_or_http(tmp_path, monkeypatch, capsys):
    import x_collector.adaptive_account_limits as adaptive
    path, source, session, _, _ = setup(tmp_path, monkeypatch)
    before = row(path)
    def broken_observations(connection, now):
        return connection.execute("SELECT * FROM TEST_ONLY_MISSING_OBSERVATIONS").fetchall()
    monkeypatch.setattr(adaptive, "read_usage_event_rows", broken_observations)
    assert main(["--username", "fixture_acct"], settings=settings_for(path, source), clock=Clock()) == 2
    assert capsys.readouterr().out == '{"result": "refused"}\n'
    assert row(path) == before and not session.calls


def test_rate_limit_evidence_added_at_lock_acquisition_blocks_request_18(tmp_path, monkeypatch, capsys):
    import x_collector.verified_session_provisioning as provisioning
    path, source, session, _, _ = setup(tmp_path, monkeypatch)
    with sqlite3.connect(path) as connection:
        connection.executescript("""
            DROP TABLE IF EXISTS account_usage_events;
            CREATE TABLE account_usage_events (
                username TEXT, occurred_at TEXT, requests_after INTEGER,
                tweets_after INTEGER, failure_kind TEXT
            );
        """)
    before = row(path)
    exclusive = provisioning._exclusive
    @contextmanager
    def add_evidence_under_lock(lock_path):
        with exclusive(lock_path) as validate:
            with sqlite3.connect(path) as connection:
                connection.execute("INSERT INTO account_usage_events VALUES (?,?,?,?,?)", (
                    "fixture_acct", Clock().now().isoformat(), 17, 53, "rate_limited",
                ))
            yield validate
    monkeypatch.setattr(provisioning, "_exclusive", add_evidence_under_lock)
    assert main(["--username", "fixture_acct"], settings=settings_for(path, source), clock=Clock()) == 2
    assert capsys.readouterr().out == '{"result": "refused"}\n'
    assert row(path) == before and not session.calls


def test_disabled_adaptation_uses_configured_cap_without_observation_read(tmp_path, monkeypatch):
    import x_collector.adaptive_account_limits as adaptive
    path, source, session, _, _ = setup(tmp_path, monkeypatch)
    def unavailable(*args, **kwargs):
        raise AssertionError("disabled adaptation must not read observations")
    monkeypatch.setattr(adaptive, "read_usage_event_rows", unavailable)
    settings = settings_for(path, source, X_COLLECTOR_SCWEET_ADAPTIVE_BUDGET_ENABLED="0")
    assert main(["--username", "fixture_acct"], settings=settings, clock=Clock()) == 0
    assert row(path)["daily_requests"] == 18 and len(session.calls) == 1


def test_startup_database_symlink_reuses_pool_without_import_or_http(tmp_path, monkeypatch):
    from x_collector.scweet_adapter import ScweetDailySearchCollector
    path, source, session, constructed, _ = setup(tmp_path, monkeypatch)
    alias = tmp_path / "TEST-configured.sqlite"
    alias.symlink_to(path.name)
    before = row(path)
    collector = ScweetDailySearchCollector.from_settings(settings_for(alias, source), Clock())
    collector._scweet_factory()
    assert constructed[-1]["provision"] is False
    assert row(path) == before and not session.calls
    # Maintenance keeps its independent no-symlink custody requirement.
    with pytest.raises(XCollectorAuthError):
        refresh(alias)
    assert row(path) == before and not session.calls


def test_startup_alias_swap_during_sqlite_probe_is_refused(tmp_path, monkeypatch):
    from x_collector.sqlite_verified_session_repository import has_existing_accounts
    path, _, _, _, _ = setup(tmp_path, monkeypatch)
    alias, other = tmp_path / "TEST-alias.sqlite", tmp_path / "TEST-other.sqlite"
    alias.symlink_to(path.name)
    other.touch()
    connect = sqlite3.connect
    def swap_alias(*args, **kwargs):
        connection = connect(*args, **kwargs)
        alias.unlink()
        alias.symlink_to(other.name)
        return connection
    monkeypatch.setattr(sqlite3, "connect", swap_alias)
    with pytest.raises(XCollectorAuthError):
        has_existing_accounts(alias)


@pytest.mark.parametrize("container", ["accounts", "mapping", "single"])
def test_named_json_string_cookies_use_actual_sdk_normalization(tmp_path, monkeypatch, container):
    path, source, session, _, _ = setup(tmp_path, monkeypatch)
    account = json.loads(source.read_text())["accounts"][0]
    account["cookies_json"] = json.dumps(account.pop("cookies"))
    payload = {"accounts": [account]} if container == "accounts" else (
        {"fixture_acct": account} if container == "mapping" else account
    )
    source.write_text(json.dumps(payload))
    assert refresh(path)
    assert row(path)["auth_token"] == "TEST_ONLY_NEW_SESSION" and len(session.calls) == 1


@pytest.mark.parametrize("cookies", [
    '{"auth_token":"TEST_ONLY_NEW_SESSION","auth_token":"TEST_ONLY_OTHER","ct0":"TEST_ONLY_NEW_CSRF"}',
    '[{"name":"auth_token","value":"TEST_ONLY_NEW_SESSION"},'
    '{"name":"auth_token","value":"TEST_ONLY_OTHER"},{"name":"ct0","value":"TEST_ONLY_NEW_CSRF"}]',
])
def test_ambiguous_json_string_cookie_credentials_refuse_before_debit(tmp_path, monkeypatch, cookies):
    path, source, session, _, _ = setup(tmp_path, monkeypatch)
    account = json.loads(source.read_text())["accounts"][0]
    del account["cookies"]
    account["cookies_json"] = cookies
    source.write_text(json.dumps({"accounts": [account]}))
    before = row(path)
    with pytest.raises(XCollectorAuthError):
        refresh(path)
    assert row(path) == before and not session.calls


@pytest.mark.parametrize("stored", [True, False])
def test_proxy_uses_trusted_sdk_record_mapping_or_settings_not_candidate(tmp_path, monkeypatch, stored):
    path, source, session, _, _ = setup(tmp_path, monkeypatch)
    session.proxies = {}  # Actual curl_cffi Session exposes this mutable mapping.
    payload = json.loads(source.read_text())
    payload["accounts"][0]["proxy_json"] = {"https": "http://TEST_ONLY_UNTRUSTED.invalid:8080"}
    source.write_text(json.dumps(payload))
    with sqlite3.connect(path) as connection:
        connection.execute("UPDATE accounts SET proxy_json=?", (
            json.dumps({"https": "http://TEST_ONLY_STORED.invalid:8080"}) if stored else None,
        ))
    from x_collector.account_pool import AccountPoolLimits
    from x_collector.verified_session_provisioning import refresh_configured_session
    settings = settings_for(path, source, X_COLLECTOR_SCWEET_PROXY="http://TEST_ONLY_FALLBACK.invalid:8080")
    assert refresh_configured_session(settings, AccountPoolLimits(30, 600), Clock(), "fixture_acct")
    expected = "http://TEST_ONLY_STORED.invalid:8080" if stored else "http://TEST_ONLY_FALLBACK.invalid:8080"
    assert session.proxies["https"] == expected
    assert len(session.calls) == 1


def test_lock_replaced_during_final_candidate_reread_refuses_auth_commit(tmp_path, monkeypatch):
    import x_collector.verified_session_provisioning as provisioning
    path, _, session, _, _ = setup(tmp_path, monkeypatch)
    before = row(path)
    read_source = provisioning._source
    reads = 0
    def replace_during_final_read(source_path):
        nonlocal reads
        reads += 1
        raw = read_source(source_path)
        if reads == 3:  # initial read, pre-debit custody, then auth-commit custody
            lock = Path(str(path) + ".social-monitor-run.lock")
            lock.rename(tmp_path / "TEST-retired-lock")
            lock.write_text("")
        return raw
    monkeypatch.setattr(provisioning, "_source", replace_during_final_read)
    with pytest.raises(XCollectorAuthError):
        refresh(path)
    assert reads == 3 and len(session.calls) == 1
    assert row(path) == {**before, "daily_requests": before["daily_requests"] + 1}


def test_day_change_after_committed_debit_refuses_send_and_retains_charge(tmp_path, monkeypatch):
    import x_collector.verified_session_provisioning as provisioning
    from x_collector.account_pool import AccountPoolLimits
    path, source, session, _, _ = setup(tmp_path, monkeypatch)
    before = row(path)
    current = [datetime(2026, 12, 5, 23, 59, 40, tzinfo=UTC)]
    class CrossingClock:
        def now(self):
            return current[0]
    debit = provisioning.debit_verification_request
    def commit_then_cross(*args, **kwargs):
        snapshot = debit(*args, **kwargs)
        current[0] = datetime(2026, 12, 6, tzinfo=UTC)
        return snapshot
    monkeypatch.setattr(provisioning, "debit_verification_request", commit_then_cross)
    with pytest.raises(XCollectorAuthError):
        provisioning.refresh_configured_session(
            settings_for(path, source), AccountPoolLimits(30, 600), CrossingClock(), "fixture_acct",
        )
    assert row(path) == {**before, "daily_requests": before["daily_requests"] + 1}
    assert not session.calls and session.closed


def test_last_ten_seconds_of_utc_day_refuse_before_reservation(tmp_path, monkeypatch):
    from x_collector.account_pool import AccountPoolLimits
    from x_collector.verified_session_provisioning import refresh_configured_session
    path, source, session, _, _ = setup(tmp_path, monkeypatch)
    before = row(path)
    class NearMidnight:
        def now(self):
            return datetime(2026, 12, 5, 23, 59, 55, tzinfo=UTC)
    with pytest.raises(XCollectorAuthError):
        refresh_configured_session(
            settings_for(path, source), AccountPoolLimits(30, 600), NearMidnight(), "fixture_acct",
        )
    assert row(path) == before and not session.calls
