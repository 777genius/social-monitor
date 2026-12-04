"""Publication-safe application rollback for the one retained-schema profile.

The existing cohort lock/journal are required. Withdraw through the product
before requesting rollback. This helper never withdraws or edits database rows.
"""
from datetime import datetime
import time

from contract import atomic, digest, require
import exact_d5_target_policy as policy
import exact_d5_target_publications as publications


def _stopped(value, fence):
    state = value['State']
    require(value['Id'] == fence['container_id'] and value['Image'] == policy.TARGET_BINDING['image_id']
            and digest(state['StartedAt']) == fence['started_at_sha256']
            and value['RestartCount'] == fence['restart_count'] and state['Running'] is False
            and state.get('Restarting') is False and state.get('OOMKilled') is False
            and state.get('Status') == 'exited' and state.get('ExitCode') in (0, 143)
            and datetime.fromisoformat(state['FinishedAt'].replace('Z', '+00:00')).timestamp()
                >= fence['intent_ns'] / 1_000_000_000, 'exact-transition-outcome-uncertain')


def _terminal_recovery(value, fence):
    """A crash is not a graceful drain; prevent restart and prove no future writes."""
    state = value['State']
    require(value['Id'] == fence['container_id'] and value['Image'] == policy.TARGET_BINDING['image_id']
            and digest(state['StartedAt']) == fence['started_at_sha256']
            and value['RestartCount'] == fence['restart_count'] and state['Running'] is False
            and state.get('Restarting') is False and state.get('Status') == 'exited'
            and type(state.get('ExitCode')) is int and state['ExitCode'] == fence['exit_code']
            and type(state.get('OOMKilled')) is bool and state['OOMKilled'] == fence['oom_killed']
            and state['FinishedAt'] == fence['finished_at']
            and value['HostConfig']['RestartPolicy'] == {'Name': 'no', 'MaximumRetryCount': 0},
            'exact-transition-outcome-uncertain')


def prepare(cohort, key, tx, admission, targets, values):
    policy.binding(admission)
    require(tx['direction'] == 'rollback', 'exact-transition-outcome-uncertain')
    api = targets.get('api')
    fence = tx.get('publication_fence')
    if fence is None:
        # Refuse before an availability effect if editions still need withdrawal.
        publications.empty(cohort.core)
        require(api is not None, 'exact-transition-outcome-uncertain')
        value = values['api']
        if api['image'] == policy.OLD_IMAGE:
            require(api['id'] == admission['previous_container_ids']['api'], 'exact-transition-outcome-uncertain')
            fence = {'mode': 'old-api', 'container_id': api['id'], 'intent_ns': time.time_ns()}
        else:
            require(api['image'] == policy.TARGET_BINDING['image_id'],
                    'exact-transition-outcome-uncertain')
            state = value['State']
            require(type(state['Running']) is bool and state.get('Restarting') is False,
                    'exact-transition-outcome-uncertain')
            fence = {'mode': 'stop-intent' if state['Running'] else 'terminal-intent', 'container_id': api['id'],
                     'started_at_sha256': digest(value['State']['StartedAt']),
                     'restart_count': value['RestartCount'], 'intent_ns': time.time_ns()}
            if not state['Running']:
                require(state.get('Status') == 'exited' and type(state.get('ExitCode')) is int
                        and type(state.get('OOMKilled')) is bool
                        and not state['FinishedAt'].startswith('0001-'), 'exact-transition-outcome-uncertain')
                fence.update(finished_at=state['FinishedAt'], exit_code=state['ExitCode'],
                             oom_killed=state['OOMKilled'], restart_policy=value['HostConfig']['RestartPolicy'])
        tx['publication_fence'] = fence
        atomic(cohort.path('transactions', key), tx)
        if fence['mode'] == 'stop-intent':
            # One Docker stop with a 60s timeout; the engine may then SIGKILL.
            # Exit 137 is uncertain and refuses cutover for explicit recovery.
            # Replay only re-observes: no second signal or stop retry.
            cohort.core.host.docker('stop', '--time', '60', api['id'])
        elif fence['mode'] == 'terminal-intent':
            # Docker may otherwise restart an exited API under its normal
            # policy. One journaled update sends no signal; Compose restores
            # the original policy when the old API is recreated.
            cohort.core.host.docker('update', '--restart=no', api['id'])
    _, targets, values = cohort.observe(admission, check_runtime=False)
    value = values.get('api')
    if fence['mode'] == 'stop-intent':
        require(value is not None, 'exact-transition-outcome-uncertain')
        _stopped(value, fence)
        census = publications.empty(cohort.core, stopped_api=True)
        fence['mode'] = 'stopped'
        fence['census_sha256'] = digest(census)
        fence['finished_at'] = value['State']['FinishedAt']
        atomic(cohort.path('transactions', key), tx)
    elif fence['mode'] == 'terminal-intent':
        require(value is not None, 'exact-transition-outcome-uncertain')
        _terminal_recovery(value, fence)
        fence['census_sha256'] = digest(publications.empty(cohort.core, stopped_api=True))
        fence['mode'] = 'terminal-recovery'
        atomic(cohort.path('transactions', key), tx)
    verify(cohort, tx, admission, targets, values)
    return targets, values


def verify(cohort, tx, admission, targets, values):
    fence = tx.get('publication_fence')
    require(isinstance(fence, dict) and fence.get('mode') in ('old-api', 'stopped', 'terminal-recovery'),
            'exact-transition-outcome-uncertain')
    api = targets.get('api')
    if api is not None and api['image'] == policy.OLD_IMAGE:
        # The restored immutable API has no preliminary import path. Its own
        # sessions may now exist; all retained payloads must still be absent.
        require(api['id'] in (admission['previous_container_ids']['api'], tx.get('created_ids', {}).get('api'))
                or ('api' in tx.get('up_intents', {}) and fence['mode'] in ('stopped', 'terminal-recovery')),
                'exact-transition-outcome-uncertain')
        publications.empty(cohort.core)
        return
    require(fence['mode'] in ('stopped', 'terminal-recovery'), 'exact-transition-outcome-uncertain')
    if api is None:
        require('api' in tx.get('up_intents', {}), 'exact-transition-outcome-uncertain')
    else:
        if fence['mode'] == 'stopped': _stopped(values['api'], fence)
        else: _terminal_recovery(values['api'], fence)
        require(values['api']['State']['FinishedAt'] == fence['finished_at'], 'exact-transition-outcome-uncertain')
    publications.empty(cohort.core, stopped_api=True)
