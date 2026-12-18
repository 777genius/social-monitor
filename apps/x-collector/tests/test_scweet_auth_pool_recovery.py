from __future__ import annotations

from datetime import UTC, datetime, timedelta
from dataclasses import replace

import pytest

from x_collector.account_pool import AccountLimitOverride, AccountPoolLimits
from x_collector.domain import XCollectorAuthError, XCollectorRateLimitError
from x_collector.scweet_account_pool_ledger import ScweetAccountPoolLedger
from x_collector.scweet_adapter import ScweetDailySearchCollector

from test_scweet_account_failover import request, tweet


def test_403_uses_the_next_actual_sdk_lease(tmp_path):
    repo, collector, leased, _ = pool(tmp_path, healthy=True)

    result = collector.collect_daily_search(request())

    assert [post.tweet_id for post in result.posts] == ["success"]
    assert leased[0] == "preferred"
    assert len(leased) > 1 and set(leased[1:]) == {"healthy"}

    # The failed account becomes eligible again after its short cooldown.
    import sqlite3
    with sqlite3.connect(repo.db_path) as db:
        resume_at, reason = db.execute(
            "SELECT available_til, cooldown_reason FROM accounts WHERE username = ?",
            ("preferred",),
        ).fetchone()
    assert reason == "auth_failed" and resume_at > datetime.now(UTC).timestamp()
    lease = repo.acquire_leases(1, "after-cooldown", "worker", now_ts=resume_at + 1)[0]
    assert lease["username"] == "preferred"
    repo.release(lease["lease_id"], {"status": 1})


def test_403_waits_for_a_cooling_account_without_bypassing_its_limit(tmp_path):
    repo, collector, leased, reset = pool(tmp_path, healthy=True, cooling=True)

    with pytest.raises(XCollectorRateLimitError) as raised:
        collector.collect_daily_search(request())

    assert leased == ["preferred"]
    assert raised.value.reset_at == reset
    assert 0 < raised.value.retry_after_ms <= 300_000

    # Simulate time passing in the SDK's own database: no real provider calls.
    import sqlite3

    with sqlite3.connect(repo.db_path) as db:
        preserved = db.execute(
            "SELECT available_til, cooldown_reason FROM accounts WHERE username = ?",
            ("healthy",),
        ).fetchone()
        assert preserved == (reset.timestamp(), "rate_limit")
        db.execute("UPDATE accounts SET available_til = 0 WHERE username = ?", ("healthy",))

    result = collector.collect_daily_search(request())
    assert [post.tweet_id for post in result.posts] == ["success"]
    assert leased[0] == "preferred" and set(leased[1:]) == {"healthy"}


def test_403_is_not_retried_when_no_other_account_exists(tmp_path):
    _, collector, leased, _ = pool(tmp_path, healthy=False)

    with pytest.raises(XCollectorAuthError):
        collector.collect_daily_search(request())

    assert leased == ["preferred"]


def test_403_does_not_wait_for_a_daily_depleted_account(tmp_path):
    import sqlite3

    repo, collector, leased, _ = pool(tmp_path, healthy=True, cooling=True)
    with sqlite3.connect(repo.db_path) as db:
        db.execute(
            "UPDATE accounts SET daily_requests = 30, last_reset_date = ? WHERE username = ?",
            (datetime.now(UTC).date().isoformat(), "healthy"),
        )

    with pytest.raises(XCollectorAuthError):
        collector.collect_daily_search(request())

    assert leased == ["preferred"]


def test_retry_limit_still_reports_an_alternative_rate_limit_reset(tmp_path):
    _, collector, leased, reset = pool(tmp_path, healthy=True, cooling=True, failing_count=3)

    with pytest.raises(XCollectorRateLimitError) as raised:
        collector.collect_daily_search(request())

    assert leased == ["preferred", "failing-2", "failing-3"]
    assert raised.value.reset_at == reset


def test_future_reset_uses_combined_available_and_cooling_budget(tmp_path):
    import sqlite3

    repo, collector, leased, reset = pool(tmp_path, healthy=True)
    repo.upsert_account({"username": "cooling", "status": 1,
                         "available_til": reset.timestamp(), "cooldown_reason": "rate_limit"})
    today = datetime.now(UTC).date().isoformat()
    with sqlite3.connect(repo.db_path) as db:
        db.execute("UPDATE accounts SET daily_requests = 28, last_reset_date = ? WHERE username = ?",
                   (today, "healthy"))
        db.execute("UPDATE accounts SET daily_requests = 27, last_reset_date = ? WHERE username = ?",
                   (today, "cooling"))

    with pytest.raises(XCollectorRateLimitError) as raised:
        collector.collect_daily_search(replace(request(), limit_per_product=80, max_items=80))

    assert leased == ["preferred"]
    assert raised.value.reset_at == reset


def test_future_reset_waits_until_enough_cooling_accounts_have_recovered(tmp_path):
    import sqlite3

    repo, collector, leased, reset = pool(tmp_path, healthy=True)
    for name, at in (("cooling-early", reset - timedelta(minutes=1)), ("cooling-late", reset)):
        repo.upsert_account({"username": name, "status": 1,
                             "available_til": at.timestamp(), "cooldown_reason": "rate_limit"})
    today = datetime.now(UTC).date().isoformat()
    with sqlite3.connect(repo.db_path) as db:
        for name, spent in (("healthy", 28), ("cooling-early", 28), ("cooling-late", 29)):
            db.execute("UPDATE accounts SET daily_requests = ?, last_reset_date = ? WHERE username = ?",
                       (spent, today, name))

    with pytest.raises(XCollectorRateLimitError) as raised:
        collector.collect_daily_search(replace(request(), limit_per_product=80, max_items=80))

    assert leased == ["preferred"]
    assert raised.value.reset_at == reset


@pytest.mark.parametrize("expired", [False, True])
def test_auth_cooldown_never_replaces_a_lease_or_existing_rate_limit(tmp_path, expired):
    import sqlite3

    repo, collector, _, reset = pool(tmp_path, healthy=True, cooling=True)
    lease = repo.acquire_leases(1, "other-run", "worker")[0]
    with sqlite3.connect(repo.db_path) as db:
        if expired:
            db.execute("UPDATE accounts SET lease_expires_at = ? WHERE id = ?",
                       (datetime.now(UTC).timestamp() - 1, lease["id"]))
        before = dict(db.execute("SELECT id, available_til FROM accounts"))
    collector._account_pool_ledger.cooldown_auth_failures(frozenset(before), datetime.now(UTC))
    with sqlite3.connect(repo.db_path) as db:
        after = dict(db.execute("SELECT id, available_til FROM accounts"))
    assert before == after
    assert reset.timestamp() in after.values()
    repo.release(lease["lease_id"], {"status": 1})


@pytest.mark.parametrize("ambiguous,record_run,run_status,extra_run", [
    (True, True, "failed", False), (False, False, "failed", False),
    (False, True, "completed", False), (False, True, "failed", True),
])
def test_no_cooldown_without_unambiguous_locked_run_evidence(
    tmp_path, ambiguous, record_run, run_status, extra_run,
):
    import sqlite3

    repo, collector, leased, _ = pool(
        tmp_path, healthy=False, ambiguous=ambiguous, record_run=record_run,
        run_status=run_status, extra_run=extra_run,
    )
    with pytest.raises(XCollectorAuthError):
        collector.collect_daily_search(request())
    assert 1 <= len(leased) <= 3
    with sqlite3.connect(repo.db_path) as db:
        reason = db.execute("SELECT cooldown_reason FROM accounts WHERE username = ?", ("preferred",)).fetchone()[0]
    assert reason is None


def test_search_restricted_account_rests_for_a_day_not_two_minutes(tmp_path):
    import sqlite3

    repo, collector, leased, _ = pool(tmp_path, healthy=False, detail=RESTRICTED_DETAIL)
    with pytest.raises(XCollectorAuthError):
        collector.collect_daily_search(request())
    with sqlite3.connect(repo.db_path) as db:
        reason, until = db.execute(
            "SELECT cooldown_reason, available_til FROM accounts WHERE username = ?", ("preferred",)
        ).fetchone()
    assert reason == "search_restricted"
    assert until - datetime.now(UTC).timestamp() > 23 * 3600


def test_plain_403_keeps_the_short_auth_cooldown(tmp_path):
    import sqlite3

    repo, collector, _, _ = pool(tmp_path, healthy=False, detail="forbidden")
    with pytest.raises(XCollectorAuthError):
        collector.collect_daily_search(request())
    with sqlite3.connect(repo.db_path) as db:
        reason = db.execute("SELECT cooldown_reason FROM accounts WHERE username = ?", ("preferred",)).fetchone()[0]
    assert reason != "search_restricted"


RESTRICTED_DETAIL = (
    '{"errors":[{"message":"Your account is suspended and is not permitted to access '
    'this feature.","code":64}]}'
)


def pool(tmp_path, *, healthy, cooling=False, ambiguous=False, record_run=True,
         run_status="failed", extra_run=False, failing_count=1, detail=""):
    # Import lazily: the graph compiler verifies the SDK is not eagerly loaded.
    from Scweet.exceptions import AuthError
    from Scweet.repos import AccountsRepo, RunsRepo

    db_path = str(tmp_path / "accounts.db")
    repo = AccountsRepo(db_path, daily_pages_limit=30, daily_tweets_limit=600)
    runs = RunsRepo(db_path)
    repo.upsert_account({"username": "preferred", "status": 1})
    for n in range(2, failing_count + 1):
        repo.upsert_account({"username": f"failing-{n}", "status": 1})
    reset = datetime.now(UTC).replace(microsecond=0) + timedelta(minutes=5)
    if healthy:
        repo.upsert_account({
            "username": "healthy", "status": 1,
            "available_til": reset.timestamp() if cooling else 0,
            "cooldown_reason": "rate_limit" if cooling else None,
        })
    limits = AccountPoolLimits(30, 600, per_account={
        "preferred": AccountLimitOverride(30, 600, priority=0),
        "healthy": AccountLimitOverride(30, 600, priority=100),
    })
    ledger = ScweetAccountPoolLedger(db_path, limits)
    leased = []

    class SearchWithRealLeases:
        def search(self, *_args, **_kwargs):
            run_id = runs.create_run("synthetic-query", {}) if record_run else "unrecorded-run"
            account = repo.acquire_leases(1, run_id, "worker")[0]
            leased.append(account["username"])
            repo.record_usage(account["lease_id"], pages=1)
            repo.release(account["lease_id"], {"status": 1})
            if account["username"] == "preferred" or account["username"].startswith("failing-"):
                if record_run:
                    runs.finalize_run(run_id, run_status, 0)
                    if extra_run:
                        runs.create_run("second-synthetic-query", {})
                events = [{
                    "kind": "api_request", "account_id": account["id"],
                    "lease_id": account["lease_id"], "status_code": 403, "detail": detail,
                }]
                if ambiguous:
                    events.append({**events[0], "lease_id": "00000000-0000-4000-8000-000000000001"})
                raise AuthError("status=403", diagnostics={"events": events})
            if record_run:
                runs.finalize_run(run_id, "completed", 1)
            return [tweet("success")]

    collector = ScweetDailySearchCollector(
        SearchWithRealLeases, scweet_db_path=db_path, account_pool_ledger=ledger,
        scweet_api_page_size=20, scweet_n_splits=1,
    )
    return repo, collector, leased, reset
