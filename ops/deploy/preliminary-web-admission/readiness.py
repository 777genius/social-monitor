"""Bounded read-only post-recreate observations; no availability effects or repairs."""
import time
from admission import Refusal, require
import install as maintenance


def observe_recreated(manifest, before, expected_basic_digest, *, timeout_seconds=30,
                      interval=.2, clock=time.monotonic, sleep=time.sleep, transient_basic_digest=None):
    started = clock()
    deadline = started + timeout_seconds
    attempts = 0
    first = last = None
    stage = 'post-recreate-runtime'

    def report(outcome, reason=None):
        return {'outcome': outcome, 'reason': reason, 'attempts': attempts,
                'elapsedSeconds': round(clock() - started, 3), 'lastStage': stage,
                'firstFailure': first, 'lastFailure': last}

    def command(args):
        remaining = deadline - clock()
        if remaining <= 0:
            raise Refusal('post-recreate-readiness-deadline')
        return maintenance.run(args, timeout=remaining, stage=stage)

    while clock() < deadline:
        attempts += 1
        try:
            stage = 'post-recreate-runtime'
            after = maintenance.check_runtime(manifest, same_process=False, run_command=command)
            require(after['id'] != before['id'], 'frontend-recreate-identity-not-changed')
            stage = 'post-recreate-nginx-test'
            command(['docker', 'exec', manifest['container'], 'nginx', '-t'])
            stage = 'post-recreate-active-basic'
            actual = maintenance.active_basic_metadata(manifest, run_command=command)
            transient = manifest['basic']['sha256'] if transient_basic_digest is None else transient_basic_digest
            if actual['sha256'] == transient and actual['sha256'] != expected_basic_digest:
                raise Refusal('active-basic-copy-still-original' if transient == manifest['basic']['sha256'] else 'active-basic-copy-still-candidate')
            require(actual['sha256'] == expected_basic_digest, 'active-basic-source-diverged')
            require(actual['stat'] == manifest['activeBasicStat'], 'active-basic-stat-changed')
            stage = 'post-recreate-runtime-closure'
            closing = maintenance.check_runtime(manifest, same_process=False, run_command=command)
            require(closing == after, 'frontend-post-observation-identity-changed')
            return closing, report('ready')
        except Refusal as error:
            if str(error) == 'post-recreate-readiness-deadline':
                error.observation = report('deadline', str(error))
                raise
            safe = error.safe if isinstance(error, maintenance.CommandFailure) else {'stage': stage, 'reason': str(error)}
            first = safe if first is None else first
            last = safe
            transient = isinstance(error, maintenance.CommandFailure) or str(error) in (
                'frontend-not-running-terminal', 'active-basic-copy-still-original', 'active-basic-copy-still-candidate')
            if not transient:
                error.observation = report('refused', str(error))
                raise
        remaining = deadline - clock()
        if remaining > 0:
            sleep(min(interval, remaining))
    error = Refusal('post-recreate-readiness-deadline')
    error.observation = report('deadline', str(error))
    raise error
