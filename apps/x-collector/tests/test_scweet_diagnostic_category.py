import logging
import os
import socket
import ssl
import subprocess
import sys
import threading
from datetime import UTC, datetime

import pytest
from x_collector.domain import XCollectorAuthError, XCollectorUnavailableError
from x_collector.scweet_diagnostic_category import _BoundedSink, _category, _write, observe_exception
from x_collector.scweet_errors import classify_scweet_error


def test_sink_drops_when_mutex_is_busy():
    sink = _BoundedSink(lambda _: None)
    with sink._lock:
        assert sink.offer(('unknown', 'unknown')) is False


@pytest.mark.skipif(not hasattr(os, 'fork'), reason='fork unavailable')
def test_forked_child_drops_without_touching_inherited_mutex():
    script = '''
import os
import x_collector.scweet_diagnostic_category as diagnostic
sink = diagnostic._SINK
assert sink is not None
sink._lock.acquire()
pid = os.fork()
if pid == 0:
    diagnostic.observe_exception(RuntimeError('synthetic'), None)
    os._exit(0)
_, status = os.waitpid(pid, 0)
sink._lock.release()
assert os.waitstatus_to_exitcode(status) == 0
'''
    subprocess.run([sys.executable, '-c', script], check=True, timeout=5)


class FixedClock:
    def now(self): return datetime(2026, 12, 2, tzinfo=UTC)


@pytest.mark.parametrize(("name", "expected"), [
    ("AuthError", "sdk_auth"), ("RateLimitError", "sdk_rate_limit"),
    ("ProxyError", "sdk_proxy"), ("NetworkError", "sdk_network"), ("RunFailed", "unknown"),
])
def test_sdk_fixed_types_only(name, expected):
    from Scweet import exceptions
    error = getattr(exceptions, name)("secret")
    assert _category(error) == expected


@pytest.mark.parametrize(("error", "expected"), [
    (TimeoutError("secret"), "timeout"), (socket.gaierror("secret"), "dns"),
    (ssl.SSLError("secret"), "tls"), (ConnectionResetError("secret"), "connection"),
    (RuntimeError("secret"), "unknown"),
])
def test_builtin_fixed_types_only(error, expected):
    assert _category(error) == expected


def test_fixed_log_and_no_traceback(caplog):
    correlation = "11111111-2222-4333-8444-555555555555"
    with caplog.at_level(logging.INFO, logger="x_collector.scweet_diagnostic_category"):
        _write(("sdk_proxy", correlation))
    assert [r.getMessage() for r in caplog.records] == [
        f"X collector diagnostic category=sdk_proxy pass={correlation}"
    ]
    assert all(r.exc_info is None and r.stack_info is None for r in caplog.records)


def test_observe_does_not_leak_or_invent_identity(monkeypatch):
    import x_collector.scweet_diagnostic_category as diagnostics
    records = []
    class Sink:
        def offer(self, record): records.append(record); return True
    monkeypatch.setattr(diagnostics, "_SINK", Sink())
    class SensitiveError(Exception):
        def __str__(self): raise AssertionError("must not stringify")
    error = SensitiveError("secret")
    error.__cause__ = TimeoutError("secret")
    observe_exception(error, "secret")
    observe_exception(error, None)
    observe_exception(error, "11111111-2222-4333-8444-555555555555")
    assert records == [("unknown", "unknown"), ("unknown", "unknown"),
                       ("unknown", "11111111-2222-4333-8444-555555555555")]


def test_bounded_sink_drops_without_waiting_for_blocked_writer():
    started = threading.Event(); release = threading.Event()
    def blocked(record):
        started.set(); release.wait(timeout=5)
    sink = _BoundedSink(blocked, capacity=1)
    try:
        assert sink.offer(("unknown", "unknown")) is True
        assert started.wait(timeout=1)
        assert sink.offer(("dns", "unknown")) is True
        # Handler is blocked and queue full; offer must return immediately.
        completed = threading.Event(); result = []
        def offer(): result.append(sink.offer(("tls", "unknown"))); completed.set()
        thread = threading.Thread(target=offer, daemon=True); thread.start()
        assert completed.wait(timeout=1)
        assert result == [False]
        assert all(not sink.offer(("unknown", "unknown")) for _ in range(1000))
    finally:
        release.set()


def test_existing_classifier_still_reads_exception_text():
    class TrackedError(Exception):
        called = False
        def __str__(self): self.called = True; return "generic"
    error = TrackedError()
    assert isinstance(classify_scweet_error(error, clock=FixedClock()), XCollectorUnavailableError)
    assert error.called is True
    from Scweet.exceptions import AuthError
    assert isinstance(classify_scweet_error(AuthError("auth"), clock=FixedClock()), XCollectorAuthError)


def test_failed_pass_uses_same_existing_observation_id(monkeypatch):
    from dataclasses import replace
    from x_collector.account_usage_observer import NoopAccountUsageObserver
    from x_collector.scweet_adapter import ScweetDailySearchCollector
    from test_scweet_account_failover import (StaticAccountLedger, account, request,
                                               RateLimitedScweet, SuccessfulScweet, FixedClock)
    correlation = "11111111-2222-4333-8444-555555555555"
    recorded, completed = [], []
    class Observer:
        def __init__(self): self.noop = NoopAccountUsageObserver()
        def __getattr__(self, name): return getattr(self.noop, name)
        def begin_pass(self, *args): return replace(self.noop.begin_pass(*args), pass_observation_id=correlation)
        def complete_pass_failure(self, request, usage, **kwargs): completed.append(usage.pass_observation_id)
    monkeypatch.setattr("x_collector.scweet_adapter.observe_exception", lambda error, pass_id: recorded.append(pass_id))
    instances = iter((RateLimitedScweet(), SuccessfulScweet()))
    collector = ScweetDailySearchCollector(lambda: next(instances), FixedClock(),
        account_pool_ledger=StaticAccountLedger((account(1), account(2))),
        account_usage_observer=Observer(), scweet_api_page_size=20, scweet_n_splits=1)
    result = collector.collect_daily_search(request())
    assert [post.tweet_id for post in result.posts] == ["success"]
    assert recorded == completed == [correlation]


def test_sink_concurrent_producers_are_bounded_without_waiting_for_publish():
    entered = threading.Event()
    release = threading.Event()
    def blocked(_):
        entered.set()
        release.wait(timeout=5)
    sink = _BoundedSink(blocked, capacity=4)
    try:
        assert sink.offer(("unknown", "unknown"))
        assert entered.wait(timeout=1)
        barrier = threading.Barrier(21)
        outcomes = []
        def worker(index):
            barrier.wait(timeout=2)
            outcomes.append(sink.offer((str(index), "unknown")))
        threads = [threading.Thread(target=worker, args=(index,), daemon=True)
                   for index in range(20)]
        for thread in threads: thread.start()
        barrier.wait(timeout=2)
        for thread in threads: thread.join(timeout=2)
        assert all(not thread.is_alive() for thread in threads)
        assert len(outcomes) == 20
        assert sum(outcomes) <= 4
        with sink._lock:
            assert len(sink._records) <= 4
    finally:
        release.set()


def test_sink_rejects_nonpositive_capacity():
    with pytest.raises(ValueError):
        _BoundedSink(lambda _: None, capacity=0)
