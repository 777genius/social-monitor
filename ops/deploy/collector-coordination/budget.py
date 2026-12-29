"""Finite native-phase admission; no service or watchdog configuration changes."""
from dataclasses import dataclass
import time
from policy import need

# Retain watchdog timeout and observed executor stop allowances: main's
# manager default is 90s; both Telegram services explicitly use 45s.
# These eligibility margins start AFTER preparation; pre-OPEN checks the
# actual credential deadline against freshly observed remaining executor time.
PHASE_SECONDS = {'main': 31 * 60 + 5 * 60 + 90,
                 'hiaimediaen': 11 * 60 + 5 * 60 + 45,
                 'machinelearningresearchnews': 11 * 60 + 5 * 60 + 45,
                 'tldrtech': 11 * 60 + 5 * 60 + 45}
SERVICE_SECONDS = {'social-monitor-posts-auto-current.service': 60 * 60,
                   'social-monitor-telegram-channel.service': 35 * 60,
                   'social-monitor-telegram-extra.service': 75 * 60}


def elapsed_now_ns():
    # Linux suspend-inclusive clock, deliberately no weaker wall-clock fallback.
    return time.clock_gettime_ns(time.CLOCK_BOOTTIME)


@dataclass(frozen=True)
class ElapsedBudget:
    """Ephemeral native timer bound, never serialized into owner/queue records."""
    deadline_ns: int

    def __post_init__(self):
        need(type(self.deadline_ns) is int and self.deadline_ns >= 0, 'executor-elapsed-bound')

    def fits(self, seconds):
        need(type(seconds) is int and seconds >= 0, 'executor-elapsed-phase')
        now = elapsed_now_ns()
        return now < self.deadline_ns and now + seconds * 1000000000 <= self.deadline_ns


def deadline(unit, started_monotonic_us, now_monotonic_us, now_epoch):
    """Project native remaining service time into the existing epoch wire field.

    The runtime adapter must validate the live service configuration against
    SERVICE_SECONDS and use its real InvocationID/start timestamp. These inputs
    are observations, never caller-selected queue request properties. Admission
    separately carries ElapsedBudget so a later wall step cannot refill time.
    """
    need(unit in SERVICE_SECONDS, 'executor-unit')
    need(all(type(n) is int for n in (started_monotonic_us, now_monotonic_us, now_epoch))
         and 0 < started_monotonic_us <= now_monotonic_us and now_epoch >= 0,
         'executor-clock-observation')
    return duration_deadline(SERVICE_SECONDS[unit],started_monotonic_us,now_monotonic_us,now_epoch)


def duration_deadline(seconds,started_monotonic_us,now_monotonic_us,now_epoch):
    need(type(seconds) is int and seconds>0 and 0<started_monotonic_us<=now_monotonic_us,
         'executor-duration-observation')
    elapsed=(now_monotonic_us-started_monotonic_us+999999)//1000000
    return now_epoch+max(0,seconds-elapsed)


def eligible(source, owner_deadline, tick_deadline, now):
    need(source in PHASE_SECONDS, 'source-not-scheduled')
    need(all(type(n) is int for n in (owner_deadline, tick_deadline, now)), 'budget-time-shape')
    return now + PHASE_SECONDS[source] <= min(owner_deadline, tick_deadline)


def verify_open_deadline(source, credential_deadline, owner_deadline, tick_deadline, now):
    """A claim cannot extend either the native credential or executor lifetime."""
    need(source in PHASE_SECONDS and all(type(n) is int for n in
         (credential_deadline, owner_deadline, tick_deadline, now)), 'open-deadline-shape')
    need(now < credential_deadline <= min(owner_deadline, tick_deadline), 'native-open-deadline')
