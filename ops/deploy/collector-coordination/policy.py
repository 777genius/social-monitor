"""Collector scheduling policy independent of storage, processes and providers."""
from dataclasses import asdict, dataclass
import hashlib
import json
import re

SOURCES = ('main', 'hiaimediaen', 'machinelearningresearchnews', 'tldrtech')


class Refusal(ValueError):
    """Privacy-safe stable classifier only."""


def need(condition, code):
    if not condition:
        raise Refusal(code)


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=True)


def sha(value):
    return hashlib.sha256(canonical(value).encode()).hexdigest()


@dataclass(frozen=True)
class Tick:
    invocation: str
    source: str
    scheduled_at: int
    deadline: int
    release_sha256: str

    def __post_init__(self):
        need(type(self.invocation) is str and re.fullmatch(r'[0-9a-f]{32}', self.invocation), 'invocation-shape')
        need(self.source in SOURCES, 'source-not-scheduled')
        need(type(self.scheduled_at) is int and type(self.deadline) is int and
             0 <= self.scheduled_at < self.deadline <= self.scheduled_at + 21600, 'tick-deadline')
        need(self.source != 'main' or self.scheduled_at // 14400 == (self.deadline - 1) // 14400,
             'main-tick-crosses-native-slot')
        need(type(self.release_sha256) is str and re.fullmatch(r'[0-9a-f]{64}', self.release_sha256), 'release-binding')

    @property
    def identity(self):
        return sha(asdict(self))


def next_source(pending, previous):
    """At most one turn per ready source; backlog cannot add extra turns."""
    available = set(pending)
    need(available <= set(SOURCES), 'queue-source-shape')
    start = (SOURCES.index(previous) + 1) % len(SOURCES) if previous in SOURCES else 0
    return next((SOURCES[(start + n) % len(SOURCES)] for n in range(len(SOURCES))
                 if SOURCES[(start + n) % len(SOURCES)] in available), None)


def validate_owner(owner):
    need(type(owner) is dict and set(owner) == {'boot_id', 'pid', 'start_ticks', 'invocation', 'unit', 'deadline'}, 'owner-shape')
    need(type(owner['pid']) is int and owner['pid'] > 1 and type(owner['start_ticks']) is str
         and re.fullmatch(r'[1-9][0-9]*', owner['start_ticks']), 'owner-process-shape')
    need(type(owner['boot_id']) is str and re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', owner['boot_id'])
         and type(owner['invocation']) is str and re.fullmatch(r'[0-9a-f]{32}', owner['invocation']), 'owner-identity-shape')

    need(owner['unit'] in ('social-monitor-posts-auto-current.service', 'social-monitor-telegram-channel.service',
                           'social-monitor-telegram-extra.service') and type(owner['deadline']) is int
         and owner['deadline'] > 0, 'executor-unit-deadline')
