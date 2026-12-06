"""Retire only X-owned archives and image tags after durable completion."""
import re
import stat
from contract import DIGEST, KEY, RUN, SHA, atomic, read_json, require, sync_dir


def images(admission):
    require(isinstance(admission, dict), 'x-retention-admission')
    patterns = {'sha': SHA, 'ci_run_id': RUN, 'ci_run_attempt': RUN,
                'image_id': DIGEST, 'previous_image_id': DIGEST}
    require(all(isinstance(admission.get(name), str) and re.fullmatch(pattern, admission[name])
                for name, pattern in patterns.items()), 'x-retention-admission')
    return {admission['image_id'], admission['previous_image_id']}


def ledger(root):
    path = root / 'retention.json'
    if not path.exists():
        require(not path.is_symlink(), 'x-retention-ledger')
        return set()
    value = read_json(path)
    require(isinstance(value, dict) and set(value) == {'version', 'images'}
            and type(value['version']) is int and value['version'] == 1
            and isinstance(value['images'], list)
            and all(isinstance(image, str) and re.fullmatch(DIGEST, image) for image in value['images'])
            and len(set(value['images'])) == len(value['images']), 'x-retention-ledger')
    return set(value['images'])


def save(root, owned):
    atomic(root / 'retention.json', {'version': 1, 'images': sorted(owned)})


def tag(image):
    return 'smrel-x-keep-' + image[7:]


def tag_exists(host, image):
    actual = host.docker('image', 'ls', '--no-trunc', '--filter',
                         'reference=' + tag(image), '--format', '{{.ID}}').decode().strip()
    require(actual in ('', image), 'retention-tag-conflict')
    return bool(actual)


def ensure_tags(host, keep):
    for image in sorted(keep):
        if not tag_exists(host, image):
            host.docker('image', 'tag', image, tag(image))
        require(tag_exists(host, image), 'retention-tag-conflict')


def retain_images(core, root, admission):
    """Caller holds controller.lock; publish ownership before the first tag effect."""
    keep = images(admission)
    save(root, ledger(root) | keep)
    ensure_tags(core.host, keep)


def finish_retention(core, root, key, admission, *, historical_admission, transaction_closed):
    """Caller has persisted a verified terminal receipt or preparation disposition."""
    # The controller supplies its canonical closure proofs without a dependency
    # from this storage helper back to the lifecycle orchestrator.
    keep = images(admission)
    require(isinstance(key, str) and re.fullmatch(KEY, key)
            and key == admission['sha'] + '-' + admission['ci_run_id'], 'x-retention-admission')
    current = root / 'transactions' / (key + '.json')
    require(transaction_closed(current) and historical_admission(root, key) == admission,
            'x-retention-journal')
    tx, owned = read_json(current), ledger(root)
    abandoned = tx['phase'] == 'prepared'
    preserved_original = (tx['direction'] == 'rollback' and tx['outcome'] == 'rolled-back'
                          and tx['created_id'] == admission.get('previous_container_id')
                          and tx.get('origin_id') == admission.get('previous_container_id'))
    required = set(keep)
    if abandoned:
        # The canonical closure callback proves a separately bound abandonment.
        # Only the unchanged original remains live; an unused candidate may retire.
        required = {admission['previous_image_id']}
        keep = set(required)
    elif preserved_original:
        # Rollback may preserve the original live owner before candidate import.
        # Its terminal proof authorizes retaining that image; it does not prove
        # the candidate was loaded or authorize introducing candidate ownership.
        required = {admission['previous_image_id']} | (keep & owned)
        keep = set(required)
    completed, newest = [], None
    for path in sorted((root / 'transactions').glob('*.json')):
        tx = read_json(path)
        bound = historical_admission(root, path.stem)
        require(bound is not None and isinstance(tx, dict) and tx.get('admission') == bound,
                'x-retention-journal')
        referenced = images(bound)
        if tx.get('phase') == 'prepared' and transaction_closed(path):
            completed.append((path.stem, bound['ci_run_attempt']))
            continue  # An abandoned preparation is never the newest rollback pair.
        if tx.get('phase') != 'finished':
            keep.update(referenced)
            continue
        require(transaction_closed(path), 'x-retention-journal')
        if newest is None or tx['started_at_ns'] > newest['started_at_ns']:
            newest = tx
        completed.append((path.stem, bound['ci_run_attempt']))
    if newest is not None:
        keep.update(images(newest['admission']))

    if preserved_original or abandoned:
        owned.add(admission['previous_image_id'])
        save(root, owned)
    require(required <= owned, 'x-retention-ledger')
    ensure_tags(core.host, owned & keep)
    # Inspect every candidate before removing any tag. Never claim a foreign tag
    # merely because its name happens to use the X prefix.
    stale = {image: tag_exists(core.host, image) for image in sorted(owned - keep)}
    payloads = []
    for completed_key, attempt in completed:
        for suffix in ('.zip', '.tar'):
            path = root / 'inbox' / (completed_key + '-' + attempt + suffix)
            try:
                info = path.lstat()
            except FileNotFoundError:
                continue
            require(stat.S_ISREG(info.st_mode), 'x-retention-payload')
            payloads.append(path)
    remaining = owned & keep
    for image, exists in stale.items():
        if not exists:
            continue  # Recover a removal whose ledger update was interrupted.
        if core.host.docker('ps', '-aq', '--filter', 'ancestor=' + image).strip():
            remaining.add(image)
        else:
            core.host.docker('image', 'rm', tag(image))
    save(root, remaining)
    for path in payloads:
        path.unlink()
    if payloads:
        sync_dir(root / 'inbox')
