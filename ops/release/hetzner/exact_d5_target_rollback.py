"""Publication-safe application rollback for the one retained-schema profile.

The existing cohort lock/journal are required. Withdraw through the product
before requesting rollback. This helper never withdraws or edits database rows.
"""
from datetime import datetime
import copy
import re
import time

from cohort_host import TARGETS
from contract import DIGEST, Denied, atomic, digest, read_json, require
from worker_host import SERVICE
import exact_d5_target_policy as policy
import exact_d5_target_publications as publications


def retain_api_replacement(tx, previous, admission):
    """Carry the forward API replacement facts across the rollback journal reset."""
    if (policy.selected(admission) and tx['direction'] == 'rollback' and previous is not None
            and previous['direction'] == 'activate' and 'api' in previous.get('up_intents', {})):
        tx['forward_api'] = {'origin_id': previous['origin_ids'].get('api'),
            'intent_ns': previous['up_intents']['api'],
            'created_id': previous.get('created_ids', {}).get('api')}


def _replacement(cohort, tx, admission, value=None):
    proof = tx.get('forward_api')
    require(isinstance(proof, dict) and set(proof) == {'origin_id', 'intent_ns', 'created_id'}
            and proof['origin_id'] == admission['previous_container_ids']['api']
            and type(proof['intent_ns']) is int and 0 < proof['intent_ns'] <= tx['started_at_ns'],
            'exact-transition-outcome-uncertain')
    if value is not None:
        require(value['Id'] != proof['origin_id']
                and proof['created_id'] in (None, value['Id'])
                and value['Image'] == policy.TARGET_BINDING['image_id'], 'exact-transition-outcome-uncertain')
        cohort.created(value, proof['intent_ns'], admission, rollback=True)


def _never_started(value, fence):
    state = value['State']
    require(value['Id'] == fence['container_id'] and value['Image'] == policy.TARGET_BINDING['image_id']
            and digest(value['Created']) == fence['created_at_sha256']
            and type(value['RestartCount']) is int and value['RestartCount'] == 0
            and state['Running'] is False and state.get('Restarting') is False
            and state.get('Status') == 'created' and type(state.get('Pid')) is int and state['Pid'] == 0
            and isinstance(state.get('StartedAt'), str) and state['StartedAt'].startswith('0001-01-01T00:00:00'),
            'exact-transition-outcome-uncertain')


def _process(value):
    return {'id': value['Id'], 'image': value['Image'],
        'runtime': {name: value.get(name) for name in ('Config', 'HostConfig', 'Mounts')},
        'restart_count': value['RestartCount'],
        'lifecycle': {name: value['State'].get(name) for name in
            ('Pid', 'StartedAt', 'FinishedAt', 'Running', 'Restarting', 'Status', 'ExitCode', 'OOMKilled')}}


def _other_processes(values):
    """No payload/config bytes enter the journal; bind the untouched cohort."""
    return digest({service: _process(value) for service, value in values.items() if service != 'api'})


def _current_cohort(cohort, tx, admission, targets, values):
    require(tx.get('phase') == 'restart-policy' and tx.get('outcome') is None
            and not any(name in tx for name in
                ('drain', 'drain_proof', 'signal_attempts', 'up_intents', 'created_ids', 'finished_at_ns'))
            and set(targets) == set(values) == set(TARGETS)
            and tx.get('origin_ids') == {service: value['id'] for service, value in targets.items()}
            and all(cohort.policy(values[service], service) == admission['runtime_sha256'][service]
                    for service in TARGETS)
            and values[SERVICE]['HostConfig']['RestartPolicy'] == admission['restart_policy'],
            'exact-transition-outcome-uncertain')
    key = admission['sha'] + '-' + admission['ci_run_id']
    path = cohort.path('receipts', key)
    require(path.is_file(), 'exact-transition-outcome-uncertain')
    receipt = read_json(path)
    require(isinstance(receipt, dict) and receipt.get('schema') == 'social-monitor-cohort-release-receipt-v1'
            and receipt.get('outcome') == 'activated' and receipt.get('scope') == list(TARGETS)
            and all(receipt.get(name) == value for name, value in cohort.core.binding(admission).items())
            and receipt.get('target_container_ids') == tx['origin_ids']
            and receipt.get('active_image_ids') == {service: value['image'] for service, value in targets.items()}
            and all(receipt.get(name) == admission[name] for name in
                ('runtime_sha256', 'snapshot_sha256', 'compose_hash'))
            and receipt.get('active_sources') == admission['desired_sources']
            and cohort.desired_frontend(values['frontend'], admission['desired_sources']),
            'exact-transition-outcome-uncertain')


def _before_compensation(cohort, tx, admission, targets, values, fence):
    _current_cohort(cohort, tx, admission, targets, values)
    require(_other_processes(values) == fence.get('other_processes_sha256'),
            'exact-transition-outcome-uncertain')


def _restarted(value, fence):
    state = value['State']
    require(value['Id'] == fence['container_id'] and value['Image'] == policy.TARGET_BINDING['image_id']
            and state['Running'] is True and state.get('Restarting') is False
            and state.get('OOMKilled') is False and state.get('Status') == 'running'
            and type(state.get('Pid')) is int and state['Pid'] > 0
            # Docker's explicit start resets RestartCount; a policy restart does not.
            and type(value['RestartCount']) is int and value['RestartCount'] == 0
            and digest(state['StartedAt']) != fence['started_at_sha256']
            and datetime.fromisoformat(state['StartedAt'].replace('Z', '+00:00')).timestamp()
                >= fence['restart_intent_ns'] / 1_000_000_000
            and datetime.fromisoformat(state['StartedAt'].replace('Z', '+00:00'))
                > datetime.fromisoformat(fence['finished_at'].replace('Z', '+00:00')),
            'exact-transition-outcome-uncertain')
    return {'pid': state['Pid'], 'started_at_sha256': digest(state['StartedAt']), 'restart_count': 0}


def _compensation_ready(cohort, tx, admission, fence):
    _, targets, values = cohort.observe(admission, check_runtime=False)
    _before_compensation(cohort, tx, admission, targets, values, fence)
    process = _restarted(values['api'], fence)
    cohort.seal(admission)
    require(cohort.core.host.probe(policy.TARGET_BINDING['image_id'], policy.TARGET_BINDING['sha']) is True,
            'exact-transition-outcome-uncertain')
    _, checked, observed = cohort.observe(admission, check_runtime=False)
    _before_compensation(cohort, tx, admission, checked, observed, fence)
    require(_restarted(observed['api'], fence) == process, 'exact-transition-outcome-uncertain')
    cohort.seal(admission)
    return process, checked, observed


def _next_fence_ready(cohort, tx, admission):
    """A completed abort is audit history, not a lifetime process identity pin."""
    _, targets, values = cohort.observe(admission, check_runtime=False)
    _current_cohort(cohort, tx, admission, targets, values)
    state = values['api']['State']
    require(type(state['Running']) is bool and state.get('Restarting') is False,
            'exact-transition-outcome-uncertain')
    if not state['Running']:
        require(state.get('Status') == 'exited' and type(state.get('ExitCode')) is int
                and type(state.get('OOMKilled')) is bool
                and not state['FinishedAt'].startswith('0001-'), 'exact-transition-outcome-uncertain')
    processes = digest({service: _process(value) for service, value in values.items()})
    cohort.seal(admission)
    if state['Running']:
        require(cohort.core.host.probe(policy.TARGET_BINDING['image_id'], policy.TARGET_BINDING['sha']) is True,
                'exact-transition-outcome-uncertain')
    _, checked, observed = cohort.observe(admission, check_runtime=False)
    _current_cohort(cohort, tx, admission, checked, observed)
    require(digest({service: _process(value) for service, value in observed.items()}) == processes,
            'exact-transition-outcome-uncertain')
    cohort.seal(admission)
    return checked, observed


def _finish_compensation(cohort, key, tx, admission, fence):
    process, _, _ = _compensation_ready(cohort, tx, admission, fence)
    history = tx.setdefault('publication_fence_aborts', [])
    require(isinstance(history, list) and len(history) < 100, 'cohort-transaction-state')
    fence.update(mode='compensated', resumed_process=process, compensated_at_ns=time.time_ns())
    history.append(copy.deepcopy(fence))
    atomic(cohort.path('transactions', key), tx)
    require(read_json(cohort.path('transactions', key)) == tx, 'cohort-transaction-state')
    # This invocation never drains/cuts over. Normal authenticated withdrawal is
    # available again; only a later empty census may begin a new fence attempt.
    error = Denied('exact-transition-evidence-changed')
    error.publication_diagnostic = {'kind': 'publication-rollback-compensated',
        'observation': fence['rejected_census'], 'restart_intent_ns': fence['restart_intent_ns']}
    raise error


def _compensate(cohort, key, tx, admission, fence, error):
    diagnostic = getattr(error, 'publication_diagnostic', {})
    observation = diagnostic.get('observation') if isinstance(diagnostic, dict) else None
    if not (isinstance(diagnostic, dict)
            and diagnostic.get('kind') == 'preliminary-payloads-or-transactions-remain'
            and isinstance(diagnostic.get('quiescence_sha256'), str)
            and re.fullmatch(DIGEST, diagnostic['quiescence_sha256'])
            and isinstance(observation, dict) and observation.get('tables') == 2
            and observation.get('api_sessions') == observation.get('prepared_transactions') == 0
            and any(observation.get(name, 0) > 0 for name in ('active', 'payloads', 'source_references'))):
        raise error
    _, targets, values = cohort.observe(admission, check_runtime=False)
    _before_compensation(cohort, tx, admission, targets, values, fence)
    _stopped(values['api'], fence)
    cohort.seal(admission)
    fence.update(mode='restart-intent', restart_intent_ns=time.time_ns(),
        finished_at=values['api']['State']['FinishedAt'], rejected_census=observation,
        quiescence_sha256=diagnostic['quiescence_sha256'])
    atomic(cohort.path('transactions', key), tx)
    # A crash/timeout after the durable intent never authorizes a second start.
    cohort.core.host.docker('start', fence['container_id'])
    _finish_compensation(cohort, key, tx, admission, fence)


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
    if fence is not None and fence['mode'] in ('restart-intent', 'compensated'):
        if fence['mode'] == 'restart-intent':
            _finish_compensation(cohort, key, tx, admission, fence)
        history = tx.get('publication_fence_aborts')
        require(isinstance(history, list) and history and history[-1] == fence
                and len(history) < 100, 'cohort-transaction-state')
        targets, values = _next_fence_ready(cohort, tx, admission)
        publications.empty(cohort.core)
        api = targets['api']
        fence = None
    if fence is None:
        history = tx.get('publication_fence_aborts', [])
        require(isinstance(history, list) and len(history) < 100, 'cohort-transaction-state')
        # Refuse before an availability effect if editions still need withdrawal.
        publications.empty(cohort.core)
        value = values.get('api')
        if api is None:
            require(value is None, 'exact-transition-outcome-uncertain')
            _replacement(cohort, tx, admission)
            fence = {'mode': 'missing-api', 'intent_ns': time.time_ns()}
            tx.setdefault('up_intents', {}).setdefault('api', fence['intent_ns'])
        elif api['image'] == policy.OLD_IMAGE:
            require(api['id'] == admission['previous_container_ids']['api'], 'exact-transition-outcome-uncertain')
            fence = {'mode': 'old-api', 'container_id': api['id'], 'intent_ns': time.time_ns()}
        elif value['State'].get('Status') == 'created':
            _replacement(cohort, tx, admission, value)
            fence = {'mode': 'never-started-api', 'container_id': api['id'],
                     'created_at_sha256': digest(value['Created']), 'intent_ns': time.time_ns()}
            _never_started(value, fence)
        else:
            require(api['image'] == policy.TARGET_BINDING['image_id'],
                    'exact-transition-outcome-uncertain')
            state = value['State']
            require(type(state['Running']) is bool and state.get('Restarting') is False,
                    'exact-transition-outcome-uncertain')
            if (state['Running'] and tx.get('phase') in ('restart-policy', 'signal', 'draining')
                    and 'drain' not in tx):
                # Refuse known drain failures before taking a healthy API down.
                # The real drain still rechecks the current process after this fence.
                require(SERVICE in targets and SERVICE in values, 'cohort-worker-missing')
                worker = values[SERVICE]
                require(worker['State']['Running'] and cohort.host.worker.signal_ready(worker),
                        'worker-drain-bootstrap')
                cohort.capability(targets[SERVICE])
            fence = {'mode': 'stop-intent' if state['Running'] else 'terminal-intent', 'container_id': api['id'],
                     'started_at_sha256': digest(value['State']['StartedAt']),
                     'restart_count': value['RestartCount'], 'intent_ns': time.time_ns()}
            if state['Running'] and set(values) == set(TARGETS):
                fence['other_processes_sha256'] = _other_processes(values)
            if not state['Running']:
                require(state.get('Status') == 'exited' and type(state.get('ExitCode')) is int
                        and type(state.get('OOMKilled')) is bool
                        and not state['FinishedAt'].startswith('0001-'), 'exact-transition-outcome-uncertain')
                fence.update(finished_at=state['FinishedAt'], exit_code=state['ExitCode'],
                             oom_killed=state['OOMKilled'], restart_policy=value['HostConfig']['RestartPolicy'])
        if fence['mode'] in ('stop-intent', 'terminal-intent'):
            cohort.seal(admission, rollback=True)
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
        try:
            census = publications.empty(cohort.core, stopped_api=True)
        except Denied as error:
            _compensate(cohort, key, tx, admission, fence, error)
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
    quiescent = ('stopped', 'terminal-recovery', 'missing-api', 'never-started-api')
    require(isinstance(fence, dict) and fence.get('mode') in ('old-api', *quiescent),
            'exact-transition-outcome-uncertain')
    api = targets.get('api')
    if api is not None and api['image'] == policy.OLD_IMAGE:
        # The restored immutable API has no preliminary import path. Its own
        # sessions may now exist; all retained payloads must still be absent.
        require(api['id'] in (admission['previous_container_ids']['api'], tx.get('created_ids', {}).get('api'))
                or ('api' in tx.get('up_intents', {}) and fence['mode'] in quiescent),
                'exact-transition-outcome-uncertain')
        publications.empty(cohort.core)
        return
    require(fence['mode'] in quiescent, 'exact-transition-outcome-uncertain')
    if fence['mode'] in ('missing-api', 'never-started-api'):
        _replacement(cohort, tx, admission)
        if api is None:
            require(values.get('api') is None and 'api' in tx.get('up_intents', {}),
                    'exact-transition-outcome-uncertain')
        else:
            require(fence['mode'] == 'never-started-api', 'exact-transition-outcome-uncertain')
            _never_started(values['api'], fence)
    elif api is None:
        require('api' in tx.get('up_intents', {}), 'exact-transition-outcome-uncertain')
    else:
        if fence['mode'] == 'stopped': _stopped(values['api'], fence)
        else: _terminal_recovery(values['api'], fence)
        require(values['api']['State']['FinishedAt'] == fence['finished_at'], 'exact-transition-outcome-uncertain')
    publications.empty(cohort.core, stopped_api=True)
