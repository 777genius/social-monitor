"""Local gRPC and synthetic Scweet: no network or real accounts."""
from concurrent import futures
from datetime import UTC, datetime
from threading import Event, Thread
from time import monotonic, sleep

import grpc
import sqlite3
from google.protobuf.timestamp_pb2 import Timestamp

from x_collector.grpc_service import XCollectorGrpcService
from x_collector.rpc_drain import RpcDrain
from x_collector.scweet_adapter import ScweetDailySearchCollector
from x_collector.scweet_run_identity import ScweetRunIdentityTracker
from x_collector.v1 import x_collector_pb2, x_collector_pb2_grpc


class SyntheticScweet:
    def __init__(self):
        self.entered = Event()
        self.release = Event()
        self.calls = []

    def search(self, query, **kwargs):
        self.calls.append(kwargs['display_type'])
        self.entered.set()
        if not self.release.wait(5):
            raise RuntimeError('Fixture search release timed out')
        return []


class CapturingService(XCollectorGrpcService):
    def CollectDailySearch(self, request, context):
        self.context = context
        return super().CollectDailySearch(request, context)


def request():
    timestamp = Timestamp()
    timestamp.FromDatetime(datetime(2026, 6, 27, 12, tzinfo=UTC))
    return x_collector_pb2.CollectDailySearchRequest(
        schema_version=1, request_id='synthetic', tenant_id='tenant', workspace_id='workspace',
        source_binding_id='binding', scan_job_id='job', correlation_id='fixture', query='synthetic',
        window_hours=24, window_end=timestamp, search_products=[
            x_collector_pb2.X_SEARCH_PRODUCT_TOP, x_collector_pb2.X_SEARCH_PRODUCT_LATEST,
        ], limit_per_product=10, max_items=20,
    )


def start_server(fake, db_path=None):
    drain = RpcDrain()
    service = CapturingService(ScweetDailySearchCollector(lambda: fake, scweet_db_path=db_path), drain=drain)
    pool = futures.ThreadPoolExecutor(max_workers=2)
    server = grpc.server(pool)
    x_collector_pb2_grpc.add_XCollectorServiceServicer_to_server(service, server)
    port = server.add_insecure_port('127.0.0.1:0')
    assert port > 0
    server.start()
    channel = grpc.insecure_channel(f'127.0.0.1:{port}')
    return drain, service, pool, server, channel


def test_cancelled_rpc_does_not_start_another_search_pass():
    fake = SyntheticScweet()
    drain, service, pool, server, channel = start_server(fake)
    drained = Event()
    thread = None
    try:
        stub = x_collector_pb2_grpc.XCollectorServiceStub(channel)
        pending = stub.CollectDailySearch.future(request(), timeout=5)
        assert fake.entered.wait(2)
        assert pending.cancel()
        deadline = monotonic() + 2
        while service.context.is_active() and monotonic() < deadline:
            sleep(.01)
        assert not service.context.is_active()
        thread = Thread(target=lambda: (drain.close_and_wait(), drained.set()))
        thread.start()
        assert not drained.wait(.05), 'the in-flight pass is still running'
        fake.release.set()
        thread.join(2)
        assert drained.is_set()
        assert len(fake.calls) == 1
    finally:
        fake.release.set()
        if thread is not None:
            thread.join(3)
        server.stop(None).wait()
        channel.close()
        pool.shutdown(wait=True)


def test_uncancelled_rpc_runs_multiple_search_passes():
    fake = SyntheticScweet()
    fake.release.set()
    _drain, _service, pool, server, channel = start_server(fake)
    try:
        stub = x_collector_pb2_grpc.XCollectorServiceStub(channel)
        response = stub.CollectDailySearch(request(), timeout=3)
        assert response.schema_version == 1
        assert len(fake.calls) >= 2
    finally:
        server.stop(None).wait()
        channel.close()
        pool.shutdown(wait=True)


def test_cancelled_rpc_waiting_for_identity_lock_does_not_start_search(tmp_path, monkeypatch):
    db_path = str(tmp_path / 'synthetic.db')
    with sqlite3.connect(db_path) as db:
        db.execute('CREATE TABLE runs (run_id TEXT PRIMARY KEY)')
    fake = SyntheticScweet()
    fake.release.set()
    drain, service, pool, server, channel = start_server(fake, db_path)
    waiting = Event()
    try:
        with ScweetRunIdentityTracker(db_path):
            original = ScweetRunIdentityTracker.__enter__
            def observe_entry(tracker):
                waiting.set()
                return original(tracker)
            monkeypatch.setattr(ScweetRunIdentityTracker, '__enter__', observe_entry)
            stub = x_collector_pb2_grpc.XCollectorServiceStub(channel)
            pending = stub.CollectDailySearch.future(request(), timeout=5)
            assert waiting.wait(2)
            assert pending.cancel()
            deadline = monotonic() + 2
            while service.context.is_active() and monotonic() < deadline:
                sleep(.01)
            assert not service.context.is_active()
        drained = Event()
        thread = Thread(target=lambda: (drain.close_and_wait(), drained.set()))
        thread.start()
        thread.join(3)
        assert drained.is_set()
        assert fake.calls == []
    finally:
        server.stop(None).wait()
        channel.close()
        pool.shutdown(wait=True)


def test_cancelling_one_rpc_does_not_cancel_another_rpc():
    class QueryScopedScweet(SyntheticScweet):
        def search(self, query, **kwargs):
            self.calls.append((query, kwargs['display_type']))
            if query == 'held query':
                self.entered.set()
                if not self.release.wait(5):
                    raise RuntimeError('Fixture search release timed out')
            return []

    fake = QueryScopedScweet()
    _drain, _service, pool, server, channel = start_server(fake)
    try:
        stub = x_collector_pb2_grpc.XCollectorServiceStub(channel)
        first = request()
        first.query = 'held query'
        pending = stub.CollectDailySearch.future(first, timeout=5)
        assert fake.entered.wait(2)
        assert pending.cancel()
        second = request()
        second.query = 'independent query'
        response = stub.CollectDailySearch(second, timeout=2)
        assert response.schema_version == 1
        assert any(query == 'independent query' for query, _ in fake.calls)
        assert not fake.release.is_set()
    finally:
        fake.release.set()
        server.stop(None).wait()
        channel.close()
        pool.shutdown(wait=True)
