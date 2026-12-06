"""Connected one-shot operator recovery: real SDK parsing/headers and real SQLite writes."""
from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime
from hashlib import sha256
import json
from pathlib import Path
import sqlite3

import pytest

from x_collector.config import XCollectorSettings
from x_collector.domain import XCollectorAuthError
from x_collector.scweet_adapter import ScweetDailySearchCollector
from x_collector.session_identity_verifier import VERIFY_CREDENTIALS_URL


@dataclass
class Clock:
    def now(self):
        return datetime(2026, 12, 5, 16, tzinfo=UTC)


class Cookies(dict):
    def set(self, name, value, **kwargs):
        self[name] = value


class Response:
    def __init__(self, payload, *, status=200, content_type="application/json", url=VERIFY_CREDENTIALS_URL):
        self.status_code, self.url = status, url
        self.headers = {"content-type": content_type}
        self.raw = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
        self.closed = False

    def iter_content(self, chunk_size):
        for index in range(0, len(self.raw), chunk_size):
            yield self.raw[index:index + chunk_size]

    def close(self):
        self.closed = True


class Session:
    def __init__(self, response, callback=None):
        self.response, self.callback = response, callback
        self.headers, self.cookies, self.calls = {}, Cookies(), []
        self.curl_options = {}
        self.closed = False

    def get(self, url, **kwargs):
        self.calls.append((url, kwargs))
        if self.callback:
            self.callback()
        return self.response

    def close(self):
        self.closed = True


def row(path):
    with sqlite3.connect(path) as connection:
        connection.row_factory = sqlite3.Row
        return dict(connection.execute("SELECT * FROM accounts").fetchone())


def assert_attempt_charged(path, before):
    assert row(path) == {**before, "daily_requests": before["daily_requests"] + 1}



def refresh(path, *, username="fixture_acct"):
    from x_collector.account_pool import AccountPoolLimits
    from x_collector.verified_session_provisioning import refresh_configured_session
    settings = XCollectorSettings.from_env({
        "X_COLLECTOR_SCWEET_DB_PATH": str(path),
        "X_COLLECTOR_SCWEET_COOKIES_FILE": str(path.parent / "TEST-candidate.json"),
    })
    return refresh_configured_session(settings, AccountPoolLimits(30, 600), Clock(), username)


def setup(tmp_path, monkeypatch, *, status=423, reason="locked", response=None):
    import Scweet
    import Scweet.account_session as account_session
    import Scweet.auth as sdk_auth
    import x_collector.session_identity_verifier as verifier
    from Scweet.account_session import AccountSessionBuilder
    from Scweet.repos import AccountsRepo

    path = tmp_path / "TEST-state.sqlite"
    AccountsRepo(str(path)).upsert_account({
        "username": "fixture_acct", "status": status, "cooldown_reason": reason,
        "auth_token": "TEST_ONLY_OLD_SESSION", "csrf": "TEST_ONLY_OLD_CSRF",
        "bearer": "TEST_ONLY_BEARER", "cookies_json": {
            "auth_token": "TEST_ONLY_OLD_SESSION", "ct0": "TEST_ONLY_OLD_CSRF",
        }, "daily_requests": 17, "daily_tweets": 53,
        "last_reset_date": "2026-12-05", "available_til": Clock().now().timestamp() - 300,
        "last_error_code": 423,
    })
    source = tmp_path / "TEST-candidate.json"
    source.write_text(json.dumps({"accounts": [{
        "username": "FIXTURE_ACCT", "bearer": "TEST_ONLY_BEARER", "cookies": {
            "auth_token": "TEST_ONLY_NEW_SESSION", "ct0": "TEST_ONLY_NEW_CSRF",
        },
    }]}))
    session = Session(response or Response({"id_str": "101", "screen_name": "FIXTURE_ACCT"}))
    monkeypatch.setattr(account_session, "DEFAULT_X_BEARER_TOKEN", "TEST_ONLY_BEARER")
    monkeypatch.setattr(sdk_auth, "DEFAULT_X_BEARER_TOKEN", "TEST_ONLY_BEARER")
    monkeypatch.setattr(verifier, "WEB_BEARER_SHA256", sha256(b"TEST_ONLY_BEARER").hexdigest())
    monkeypatch.setattr(AccountSessionBuilder, "_build_sync_factory", lambda self: lambda: session)
    constructed = []

    class NoNetworkScweet:
        def __init__(self, **kwargs):
            constructed.append(kwargs)
            if kwargs["provision"]:
                # Execute the real legacy public import, excluding only live
                # bootstrap/manifest I/O. This retains the pre-fix regression.
                from Scweet import ScweetDB
                ScweetDB(kwargs["db_path"]).import_accounts_from_sources(
                    cookies_file=kwargs["cookies_file"], bootstrap_strategy="none",
                )

    monkeypatch.setattr(Scweet, "Scweet", NoNetworkScweet)
    settings = XCollectorSettings.from_env({
        "X_COLLECTOR_SCWEET_DB_PATH": str(path),
        "X_COLLECTOR_SCWEET_COOKIES_FILE": str(source),
        "X_COLLECTOR_SCWEET_MANIFEST_SCRAPE_ON_INIT": "0",
    })
    collector = ScweetDailySearchCollector.from_settings(settings, Clock())
    return path, source, session, constructed, collector


@pytest.mark.parametrize("status,reason", [(423, "locked"), (1, "auth_failed")])
def test_operator_verifies_equal_quality_candidate_then_recovers_auth_state(tmp_path, monkeypatch, status, reason):
    path, _, session, constructed, collector = setup(tmp_path, monkeypatch, status=status, reason=reason)
    before = row(path)
    refresh(path)
    after = row(path)
    assert after["auth_token"] == "TEST_ONLY_NEW_SESSION"
    assert after["csrf"] == "TEST_ONLY_NEW_CSRF"
    assert after["status"] == 1
    assert after["available_til"] is None and after["cooldown_reason"] is None
    assert after["last_error_code"] is None
    changed = {"auth_token", "csrf", "bearer", "cookies_json", "status",
               "available_til", "cooldown_reason", "last_error_code", "daily_requests"}
    assert after["daily_requests"] == before["daily_requests"] + 1
    assert {k:v for k,v in after.items() if k not in changed} == {
        k:v for k,v in before.items() if k not in changed}
    collector._scweet_factory()
    assert constructed[-1]["provision"] is False
    assert session.calls == [(VERIFY_CREDENTIALS_URL, {
        "timeout": 10, "allow_redirects": False, "stream": True})]
    # The real SDK builder applied the new candidate, not the old DB session.
    assert session.cookies["auth_token"] == "TEST_ONLY_NEW_SESSION"
    assert session.headers["X-Csrf-Token"] == "TEST_ONLY_NEW_CSRF"
    assert session.closed and session.response.closed


@pytest.mark.parametrize("payload", [
    {}, {"suspended": False}, {"id_str": "0", "screen_name": "fixture_acct"},
    {"id_str": "101", "screen_name": "fixture_other"},
    {"id_str": "101", "screen_name": "fixture_acct", "errors": [{"code": 326}]},
    {"id_str": "101", "screen_name": "fixture_acct", "guest_token": "TEST_ONLY_GUEST"},
    {"id_str": "101", "screen_name": "fixture_acct", "suspended": True},
    {"id_str": "101", "screen_name": "fixture_acct", "needs_phone_verification": True},
    {"id_str": "101", "screen_name": "fixture_acct", "require_some_consent": True},
    {"id_str": "101", "id": 102, "screen_name": "fixture_acct"},
    {"id_str": "101", "screen_name": "fixture_acct", "error": "challenge"},
    {"id_str": "101", "screen_name": "fixture_acct", "code": 326},
    {"id_str": "101", "screen_name": "fixture_acct", "challenge_required": True},
    b'{"id_str":"101","screen_name":"fixture_acct","id_str":"102"}',
])
def test_identity_failure_even_http200_preserves_auth_and_charges_attempt(tmp_path, monkeypatch, payload):
    path, _, session, constructed, collector = setup(tmp_path, monkeypatch, response=Response(payload))
    before = row(path)
    with pytest.raises(XCollectorAuthError) as error:
        refresh(path)
    assert_attempt_charged(path, before)
    assert not constructed
    assert "TEST_ONLY" not in str(error.value)
    assert session.closed and session.response.closed


@pytest.mark.parametrize("response", [
    Response({}, status=401), Response({}, status=403), Response({}, status=429),
    Response({}, status=302, url="https://x.com/account/access"),
    Response(b"<html>TEST_ONLY_LOGIN</html>", content_type="text/html"),
    Response(b"x" * 65_537),
])
def test_unsupported_transport_response_fails_closed(tmp_path, monkeypatch, response):
    path, _, _, constructed, collector = setup(tmp_path, monkeypatch, response=response)
    before = row(path)
    with pytest.raises(XCollectorAuthError):
        refresh(path)
    assert_attempt_charged(path, before)
    assert not constructed


def test_active_lease_refuses_before_verification(tmp_path, monkeypatch):
    path, _, session, _, collector = setup(tmp_path, monkeypatch)
    with sqlite3.connect(path) as connection:
        connection.execute("UPDATE accounts SET busy=1,lease_id='TEST_ONLY_LEASE'")
    before = row(path)
    with pytest.raises(XCollectorAuthError):
        refresh(path)
    assert not session.calls and row(path) == before


def test_budget_race_during_verification_refuses_cas_without_lost_update(tmp_path, monkeypatch):
    path, _, session, _, collector = setup(tmp_path, monkeypatch)
    before = row(path)
    def concurrent_update():
        with sqlite3.connect(path) as connection:
            connection.execute("UPDATE accounts SET daily_requests=daily_requests+1")
    session.callback = concurrent_update
    with pytest.raises(XCollectorAuthError):
        refresh(path)
    after = row(path)
    assert after["daily_requests"] == before["daily_requests"] + 2
    assert all(after[k] == v for k,v in before.items() if k != "daily_requests")


def test_changed_candidate_file_during_verification_refuses_commit(tmp_path, monkeypatch):
    path, source, session, _, collector = setup(tmp_path, monkeypatch)
    before = row(path)
    session.callback = lambda: source.write_text('{"accounts":[]}')
    with pytest.raises(XCollectorAuthError):
        refresh(path)
    assert_attempt_charged(path, before)


@pytest.mark.parametrize("unchanged", [True, False])
def test_startup_is_prepared_but_not_recovered_or_probed(tmp_path, monkeypatch, unchanged):
    path, source, session, constructed, collector = setup(tmp_path, monkeypatch)
    if unchanged:
        source.write_text(source.read_text().replace("TEST_ONLY_NEW", "TEST_ONLY_OLD"))
    before = row(path)
    collector._scweet_factory()
    assert not session.calls and constructed[-1]["provision"] is False
    assert row(path) == before


def test_spent_budget_refuses_without_reset_or_verification(tmp_path, monkeypatch):
    path, _, session, _, collector = setup(tmp_path, monkeypatch)
    with sqlite3.connect(path) as connection:
        connection.execute("UPDATE accounts SET daily_requests=30")
    before = row(path)
    with pytest.raises(XCollectorAuthError):
        refresh(path)
    assert row(path) == before and not session.calls


def test_transport_exception_is_redacted(tmp_path, monkeypatch, caplog):
    path, _, session, _, collector = setup(tmp_path, monkeypatch)
    before = row(path)
    def failure():
        raise RuntimeError("TEST_ONLY_NEW_SESSION TEST_ONLY_NEW_CSRF")
    session.callback = failure
    with pytest.raises(XCollectorAuthError) as error:
        refresh(path)
    assert_attempt_charged(path, before)
    assert "TEST_ONLY_NEW" not in str(error.value) + caplog.text


def test_independent_future_cooldown_is_not_cleared_or_probed(tmp_path, monkeypatch):
    path, _, session, _, collector = setup(tmp_path, monkeypatch, status=1, reason="rate_limit")
    with sqlite3.connect(path) as connection:
        connection.execute("UPDATE accounts SET available_til=?", (Clock().now().timestamp()+300,))
    before = row(path)
    with pytest.raises(XCollectorAuthError):
        refresh(path)
    assert row(path) == before and not session.calls


def test_lock_inode_swap_during_verification_rolls_back(tmp_path, monkeypatch):
    path, _, session, _, collector = setup(tmp_path, monkeypatch)
    before = row(path)
    lock = Path(str(path) + ".social-monitor-run.lock")
    def swap():
        lock.rename(tmp_path / "TEST-retained-old-lock")
        lock.write_text("")
    session.callback = swap
    with pytest.raises(XCollectorAuthError):
        refresh(path)
    assert_attempt_charged(path, before)


def test_missing_or_wrong_current_identity_never_authorizes_from_cookie_values(tmp_path, monkeypatch):
    response = Response({"id_str": "101", "screen_name": "fixture_other"})
    path, source, _, _, collector = setup(tmp_path, monkeypatch, response=response)
    payload = json.loads(source.read_text())
    payload["accounts"][0]["cookies"]["twid"] = "TEST_ONLY_CLAIMED_EXPECTED_ID"
    source.write_text(json.dumps(payload))
    before = row(path)
    with pytest.raises(XCollectorAuthError):
        refresh(path)
    assert_attempt_charged(path, before)


def test_user_oauth_bearer_cannot_substitute_for_the_cookie_identity(tmp_path, monkeypatch):
    path, source, session, _, collector = setup(tmp_path, monkeypatch)
    payload = json.loads(source.read_text())
    payload["accounts"][0]["bearer"] = "TEST_ONLY_OTHER_USER_OAUTH"
    source.write_text(json.dumps(payload))
    before = row(path)
    with pytest.raises(XCollectorAuthError):
        refresh(path)
    assert row(path) == before and not session.calls


def test_stream_deadline_preserves_auth_and_charges_attempt(tmp_path, monkeypatch):
    import x_collector.session_identity_verifier as verifier
    path, _, _, _, collector = setup(tmp_path, monkeypatch)
    times = iter([0.0, 0.0, 0.0, 11.0])
    monkeypatch.setattr(verifier, "monotonic", lambda: next(times))
    before = row(path)
    with pytest.raises(XCollectorAuthError):
        refresh(path)
    assert_attempt_charged(path, before)


def test_native_transfer_timeout_uses_remaining_deadline_after_debit(tmp_path, monkeypatch):
    from curl_cffi import CurlOpt
    import x_collector.session_identity_verifier as verifier
    path, _, session, _, _ = setup(tmp_path, monkeypatch)
    times = iter([0.0, 2.5, 2.5, 2.5, 2.5])
    monkeypatch.setattr(verifier, "monotonic", lambda: next(times))
    refresh(path)
    assert session.curl_options[CurlOpt.TIMEOUT_MS] == 7500
    assert len(session.calls) == 1


def test_unsupported_transport_refuses_before_budget_reservation(tmp_path, monkeypatch):
    path, _, session, _, _ = setup(tmp_path, monkeypatch)
    session.curl_options = None
    before = row(path)
    with pytest.raises(XCollectorAuthError):
        refresh(path)
    assert row(path) == before and not session.calls and session.closed


def test_deadline_expiry_after_reservation_refuses_send_and_retains_debit(tmp_path, monkeypatch):
    import x_collector.session_identity_verifier as verifier
    path, _, session, _, _ = setup(tmp_path, monkeypatch)
    times = iter([0.0, 11.0])
    monkeypatch.setattr(verifier, "monotonic", lambda: next(times))
    before = row(path)
    with pytest.raises(XCollectorAuthError):
        refresh(path)
    assert_attempt_charged(path, before)
    assert not session.calls and session.closed


def test_late_end_of_stream_cannot_authorize_replacement(tmp_path, monkeypatch):
    import x_collector.session_identity_verifier as verifier
    elapsed = [0.0]
    class LateEnd(Response):
        def iter_content(self, chunk_size):
            yield self.raw
            elapsed[0] = 11.0
    path, _, session, _, _ = setup(tmp_path, monkeypatch, response=LateEnd({
        "id_str": "101", "screen_name": "fixture_acct",
    }))
    monkeypatch.setattr(verifier, "monotonic", lambda: elapsed[0])
    before = row(path)
    with pytest.raises(XCollectorAuthError):
        refresh(path)
    assert_attempt_charged(path, before)
    assert len(session.calls) == 1 and session.closed and session.response.closed


@pytest.mark.parametrize("explicit_bearer", [True, False])
def test_ambient_nonweb_bearer_cannot_become_the_identity_trust_anchor(tmp_path, monkeypatch, explicit_bearer):
    import Scweet.account_session as account_session
    import Scweet.auth as sdk_auth
    path, source, session, _, _ = setup(tmp_path, monkeypatch)
    monkeypatch.setattr(account_session, "DEFAULT_X_BEARER_TOKEN", "TEST_ONLY_USER_OAUTH")
    monkeypatch.setattr(sdk_auth, "DEFAULT_X_BEARER_TOKEN", "TEST_ONLY_USER_OAUTH")
    payload = json.loads(source.read_text())
    if explicit_bearer:
        payload["accounts"][0]["bearer"] = "TEST_ONLY_USER_OAUTH"
    else:
        del payload["accounts"][0]["bearer"]
    source.write_text(json.dumps(payload))
    before = row(path)
    with pytest.raises(XCollectorAuthError):
        refresh(path)
    assert row(path) == before and not session.calls


def test_unknown_selected_account_is_not_onboarded_into_existing_pool(tmp_path, monkeypatch):
    path, source, session, _, collector = setup(tmp_path, monkeypatch)
    payload = json.loads(source.read_text())
    payload["accounts"].append({"username": "fixture_new", "cookies": {
        "auth_token": "TEST_ONLY_ADDITIONAL_SESSION", "ct0": "TEST_ONLY_ADDITIONAL_CSRF",
    }})
    source.write_text(json.dumps(payload))
    before = row(path)
    with pytest.raises(XCollectorAuthError):
        refresh(path, username="fixture_new")
    assert row(path) == before and not session.calls


def test_known_id_factory_reuses_session_inside_its_existing_run_lock(tmp_path, monkeypatch):
    import builtins
    from x_collector.scweet_run_identity import ScweetRunIdentityTracker
    path, _, session, constructed, collector = setup(tmp_path, monkeypatch)
    before = row(path)
    with ScweetRunIdentityTracker(str(path)):
        original_import = builtins.__import__
        def guard(name, *args, **kwargs):
            if name.rsplit(".", 1)[-1] in (
                "verified_session_provisioning", "session_identity_verifier",
                "sqlite_verified_session_repository", "session_refresh",
            ):
                raise AssertionError("lookup must not import session recovery")
            return original_import(name, *args, **kwargs)
        with monkeypatch.context() as scoped:
            scoped.setattr(builtins, "__import__", guard)
            collector._post_lookup_factory()
    assert constructed[-1]["provision"] is False
    assert row(path) == before and not session.calls


def test_cookies_only_replacement_is_verified_and_persisted(tmp_path, monkeypatch):
    path, source, session, _, collector = setup(tmp_path, monkeypatch, status=1, reason=None)
    with sqlite3.connect(path) as connection:
        connection.execute("UPDATE accounts SET available_til=NULL")
    payload = json.loads(source.read_text().replace("TEST_ONLY_NEW", "TEST_ONLY_OLD"))
    payload["accounts"][0]["cookies"]["lang"] = "TEST_ONLY_LANGUAGE"
    source.write_text(json.dumps(payload))
    before = row(path)
    refresh(path)
    after = row(path)
    assert len(session.calls) == 1 and after["auth_token"] == before["auth_token"]
    assert json.loads(after["cookies_json"])["lang"] == "TEST_ONLY_LANGUAGE"
    assert after["daily_requests"] == before["daily_requests"] + 1


def test_standard_cookie_file_uses_sdk_default_when_bearer_is_omitted(tmp_path, monkeypatch):
    path, source, session, _, collector = setup(tmp_path, monkeypatch)
    payload = json.loads(source.read_text())
    del payload["accounts"][0]["bearer"]
    source.write_text(json.dumps(payload))
    with sqlite3.connect(path) as connection:
        connection.execute("UPDATE accounts SET bearer=NULL")
    refresh(path)
    assert row(path)["auth_token"] == "TEST_ONLY_NEW_SESSION"
    assert session.headers["Authorization"] == "Bearer TEST_ONLY_BEARER"


def test_healthy_equal_canonical_session_needs_no_auth_probe(tmp_path, monkeypatch):
    path, source, session, _, collector = setup(tmp_path, monkeypatch, status=1, reason=None)
    payload = json.loads(source.read_text().replace("TEST_ONLY_NEW", "TEST_ONLY_OLD"))
    del payload["accounts"][0]["bearer"]
    source.write_text(json.dumps(payload, indent=2))
    with sqlite3.connect(path) as connection:
        connection.execute("UPDATE accounts SET bearer=NULL,available_til=NULL")
    before = row(path)
    refresh(path)
    assert row(path) == before and not session.calls


def test_explicit_unchanged_stale_session_can_be_reverified_after_cooldown(tmp_path, monkeypatch):
    path, source, session, _, _ = setup(tmp_path, monkeypatch)
    source.write_text(source.read_text().replace("TEST_ONLY_NEW", "TEST_ONLY_OLD"))
    assert refresh(path) is True
    assert len(session.calls) == 1 and row(path)["status"] == 1


@pytest.mark.parametrize("reason,status", [("locked", 423), ("auth_failed", 1)])
def test_future_auth_cooldown_refuses_explicit_verification(tmp_path, monkeypatch, reason, status):
    path, _, session, _, _ = setup(tmp_path, monkeypatch, reason=reason, status=status)
    with sqlite3.connect(path) as connection:
        connection.execute("UPDATE accounts SET available_til=?", (Clock().now().timestamp()+300,))
    before = row(path)
    with pytest.raises(XCollectorAuthError):
        refresh(path)
    assert row(path) == before and not session.calls


def test_cli_connected_success_returns_only_safe_receipt(tmp_path, monkeypatch, capsys):
    from x_collector.session_refresh import main
    path, source, session, _, _ = setup(tmp_path, monkeypatch)
    settings = XCollectorSettings.from_env({
        "X_COLLECTOR_SCWEET_DB_PATH": str(path),
        "X_COLLECTOR_SCWEET_COOKIES_FILE": str(source),
    })
    assert main(["--username", "fixture_acct"], settings=settings, clock=Clock()) == 0
    assert capsys.readouterr().out == '{"result": "updated"}\n'
    assert len(session.calls) == 1 and row(path)["auth_token"] == "TEST_ONLY_NEW_SESSION"
    assert main(["--username", "fixture_acct"], settings=settings, clock=Clock()) == 0
    assert capsys.readouterr().out == '{"result": "unchanged"}\n'
    assert len(session.calls) == 1


def test_cli_refusal_redacts_arguments_and_never_writes(tmp_path, monkeypatch, capsys):
    from x_collector.session_refresh import main
    path, _, session, _, _ = setup(tmp_path, monkeypatch)
    before = row(path)
    assert main(["--unknown", "TEST_ONLY_SECRET_ARGUMENT"]) == 2
    captured = capsys.readouterr()
    assert captured.out == '{"result": "refused"}\n' and not captured.err
    assert not session.calls and row(path) == before


def test_explicit_maintenance_refuses_collector_run_lock(tmp_path, monkeypatch):
    from x_collector.scweet_run_identity import ScweetRunIdentityTracker
    path, _, session, _, _ = setup(tmp_path, monkeypatch)
    before = row(path)
    with ScweetRunIdentityTracker(str(path)):
        with pytest.raises(XCollectorAuthError):
            refresh(path)
    assert not session.calls and row(path) == before


def test_cli_respects_configured_account_limit_before_http(tmp_path, monkeypatch, capsys):
    from x_collector.session_refresh import main
    path, source, session, _, _ = setup(tmp_path, monkeypatch)
    settings = XCollectorSettings.from_env({
        "X_COLLECTOR_SCWEET_DB_PATH": str(path),
        "X_COLLECTOR_SCWEET_COOKIES_FILE": str(source),
        "X_COLLECTOR_SCWEET_DAILY_REQUESTS_LIMIT": "17",
    })
    before = row(path)
    assert main(["--username", "fixture_acct"], settings=settings, clock=Clock()) == 2
    assert capsys.readouterr().out == '{"result": "refused"}\n'
    assert row(path) == before and not session.calls


def test_last_request_is_debited_even_on_failure_and_cannot_be_reused(tmp_path, monkeypatch):
    path, _, session, _, _ = setup(tmp_path, monkeypatch, response=Response({}, status=429))
    with sqlite3.connect(path) as connection:
        connection.execute("UPDATE accounts SET daily_requests=29")
    before = row(path)
    for _ in range(2):
        with pytest.raises(XCollectorAuthError):
            refresh(path)
    assert_attempt_charged(path, before)
    assert len(session.calls) == 1


@pytest.mark.parametrize("reset", [None, "2026-12-04"])
def test_failure_debits_current_day_once_and_preserves_auth_after_rollover(tmp_path, monkeypatch, reset):
    path, _, session, _, _ = setup(tmp_path, monkeypatch, response=Response({}, status=401))
    with sqlite3.connect(path) as connection:
        connection.execute("UPDATE accounts SET last_reset_date=?,daily_requests=30,daily_tweets=600", (reset,))
    before = row(path)
    for requests in (1, 2):
        with pytest.raises(XCollectorAuthError):
            refresh(path)
        assert row(path) == {**before, "daily_requests": requests, "daily_tweets": 0,
                             "last_reset_date": "2026-12-05"}
    assert len(session.calls) == 2


def test_debit_uses_current_utc_day_at_the_send_boundary(tmp_path, monkeypatch):
    from Scweet.account_session import AccountSessionBuilder
    from x_collector.account_pool import AccountPoolLimits
    from x_collector.verified_session_provisioning import refresh_configured_session
    path, source, session, _, _ = setup(tmp_path, monkeypatch)
    current = [datetime(2026, 12, 5, 23, 59, 59, tzinfo=UTC)]
    class MidnightClock:
        def now(self):
            return current[0]
    def build_session():
        current[0] = datetime(2026, 12, 6, tzinfo=UTC)
        return session
    monkeypatch.setattr(AccountSessionBuilder, "_build_sync_factory", lambda self: build_session)
    settings = XCollectorSettings.from_env({
        "X_COLLECTOR_SCWEET_DB_PATH": str(path),
        "X_COLLECTOR_SCWEET_COOKIES_FILE": str(source),
    })
    assert refresh_configured_session(settings, AccountPoolLimits(30, 600), MidnightClock(), "fixture_acct")
    after = row(path)
    assert after["last_reset_date"] == "2026-12-06"
    assert after["daily_requests"] == 1 and after["daily_tweets"] == 0
    assert len(session.calls) == 1
