"""Wait for the cgroup keeper's drain receipt before releasing a test cluster."""
import subprocess
import time


class TerminationState:
    def __init__(self):
        self.requested = False
        self.child = None

    def handle(self, _signum, _frame):
        self.requested = True
        if self.child is not None:
            try:
                self.child.terminate()
            except ProcessLookupError:
                pass

    def check(self):
        if self.requested:
            raise SystemExit('source isolation test interrupted')


class ContainmentUnproven(RuntimeError):
    pass


class ContainmentCustody:
    def __init__(self):
        self.unproven = False


def run_contained(args, *, cwd, env, timeout, custody, termination, drain_timeout=30, **kwargs):
    # A signal during Popen can occur after fork and before it returns a PID.
    custody.unproven = True
    child = subprocess.Popen(args, cwd=cwd, env=env, start_new_session=True, **kwargs)
    termination.child = child
    interruption = None
    deadline = time.monotonic() + timeout
    drain_deadline = None
    try:
        while True:
            now = time.monotonic()
            if drain_deadline is None and (termination.requested or now >= deadline):
                if not termination.requested:
                    interruption = subprocess.TimeoutExpired(args, timeout)
                try:
                    child.terminate()
                except ProcessLookupError:
                    pass
                drain_deadline = now + drain_timeout
            if drain_deadline is not None and now >= drain_deadline:
                raise ContainmentUnproven('test cgroup drain not confirmed')
            until = drain_deadline if drain_deadline is not None else deadline
            try:
                code = child.wait(timeout=min(0.1, max(0.001, until - now)))
                break
            except subprocess.TimeoutExpired:
                pass
    except ContainmentUnproven:
        raise
    except BaseException as error:
        interruption = error
        try:
            child.terminate()
        except ProcessLookupError:
            pass
        try:
            code = child.wait(timeout=drain_timeout)
        except subprocess.TimeoutExpired as drain_error:
            raise ContainmentUnproven('test cgroup drain not confirmed') from drain_error
    finally:
        termination.child = None
    # Only these wrapper exits are emitted after runLifecycle returns, which
    # itself requires the keeper's drained message and closure.
    if code not in (0, 80):
        raise ContainmentUnproven('test cgroup drain receipt missing')
    custody.unproven = False
    if interruption is not None:
        raise interruption
    termination.check()
    if code != 0:
        raise subprocess.CalledProcessError(code, args)
