"""Cooperative cancellation for the current synchronous gRPC handler."""
from __future__ import annotations

from contextlib import contextmanager
from contextvars import ContextVar
from typing import Callable, Iterator

from .domain import XCollectorCancelledError

_active: ContextVar[Callable[[], bool] | None] = ContextVar('x_collector_request_active', default=None)


@contextmanager
def request_activity(is_active: Callable[[], bool]) -> Iterator[None]:
    token = _active.set(is_active)
    try:
        yield
    finally:
        _active.reset(token)


def throw_if_cancelled() -> None:
    is_active = _active.get()
    if is_active is not None and not is_active():
        raise XCollectorCancelledError('X collection cancelled')
