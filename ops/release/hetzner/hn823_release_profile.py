"""Source qualification only; public defaults deliberately grant no release authority.

Combined immutable source 2eda is a reference, not proof of current host state.
The actually deployed paired base and final release anchor remain unset.
Only a separately reviewed private finalizer may bind actual parameters after
exact CI and fresh host evidence, through the normal controller updater.
"""
import hashlib
import re

from contract import DIGEST, Denied, digest, require
from operator_config import decode, sha_bytes

BASE = None
ANCHOR = None
ANCHOR_DELTA = None
ANCHOR_PATHS = None
SOURCE_HEAD = '2eda1c9e5837307f35b48d82ffe064efb78814a8'
SOURCE_DELTA = 'sha256:514ef8bcddeb5b4d1a4b9add2be44d2b25e33ab5f5c5f45455f5bf9aa559dea1'

REFERENCE_BASE = '697b86f55a2763362ec7de9653d8e65f960461f6'
SOURCE_SEGMENTS = (('697b86f55a2763362ec7de9653d8e65f960461f6',
  '041c367926e2d6138d09048979c6b46a56c3077f',
  182,
  'sha256:bef1e94279e741d28fe92e0b80a6c3c5cc0225d597fa267f552e12d8b995b18e'),
 ('041c367926e2d6138d09048979c6b46a56c3077f',
  '100eb1a3a8e5ad61fa9372da1208e73bcd76b822',
  6,
  'sha256:1917ebd3aba541c0a8fda6b7edae1d068420cbf26ceb3047cfc8d3b12144c85c'),
 ('100eb1a3a8e5ad61fa9372da1208e73bcd76b822',
  '619498cb9faa518192b9aad50fb79715d5106c60',
  47,
  'sha256:38515bfb971a7155a25a6483251c987c06d8ae5d5ef7507ed45a61a08e8549b5'),
 ('041c367926e2d6138d09048979c6b46a56c3077f',
  '5ff00bcb0c5480befd2aaf8cd4eea335b6046bac',
  54,
  'sha256:13c0632de5887f536252114d7bade9075f5fbc53e4972839f9407e83862b33c2'))
SCHEMA = 'social-monitor-hn823-reviewed-runtime-v1'
BUILD_FIELDS = {'build_contract_sha256', 'before_blob', 'after_blob', 'before_sha256', 'after_sha256'}
FIELDS = {'schema', 'base', 'head', 'anchor', 'delta_sha256', 'anchor_delta_sha256',
          'anchor_path_count', 'continuation', 'build'}


def bound():
    require(all(isinstance(value, str) and re.fullmatch(r'[0-9a-f]{40}', value)
                for value in (BASE, ANCHOR)) and BASE != ANCHOR
            and isinstance(ANCHOR_DELTA, str) and re.fullmatch(DIGEST, ANCHOR_DELTA)
            and isinstance(ANCHOR_PATHS, frozenset) and ANCHOR_PATHS,
            'hn823-profile-unbound')


def rows(old, new):
    paths = sorted(p for p in old.keys() | new.keys() if old.get(p) != new.get(p))
    return [{'path': p, 'before': old.get(p), 'after': new.get(p)} for p in paths]


def composed_source_rows(gh):
    """Source-only exact composition; overlapping rows chain through their real before bytes."""
    original = gh.tree(REFERENCE_BASE)
    composed = dict(original)
    for base, head, count, checksum in SOURCE_SEGMENTS:
        segment = rows(gh.tree(base), gh.tree(head))
        require(len(segment) == count and digest(segment) == checksum, 'hn823-source-segment')
        for row in segment:
            path = row['path']
            require(composed.get(path) == row['before'], 'hn823-source-overlap')
            if row['after'] is None:
                composed.pop(path, None)
            else:
                composed[path] = row['after']
    require(composed == gh.tree(SOURCE_HEAD), 'hn823-source-composition')
    result = rows(original, composed)
    require(len(result) == 267 and digest(result) == SOURCE_DELTA, 'hn823-reviewed-source')
    return result


def qualify_boundary(old, new, reviewed_source_rows, *, is_ci_path):
    """Offline binding preparation only; returns data, never sets BASE/ANCHOR/GO.

    Actual source bytes for all 267 reviewed composed paths must match 2eda's exact delta.
    Additional runtime, dependency, schema, hook or authority paths are refused.
    This does not establish deployed base, merged anchor, CI, grants or host state.
    """
    require(len(reviewed_source_rows) == 267 and digest(reviewed_source_rows) == SOURCE_DELTA,
            'hn823-reviewed-source')
    # Reconstruct the exact reviewed source first, then classify continuation.
    # A controller fix can legitimately touch an already-reviewed ops/release row;
    # direct before→final row equality would incorrectly reject that overlap.
    reference = dict(old)
    for row in reviewed_source_rows:
        path = row['path']
        require(reference.get(path) == row['before'], 'hn823-runtime-boundary')
        if row['after'] is None:
            reference.pop(path, None)
        else:
            reference[path] = row['after']
    require(all(is_ci_path(row['path']) for row in rows(reference, new)), 'hn823-runtime-boundary')
    delta = rows(old, new)
    return {'anchor_delta_sha256': digest(delta), 'anchor_path_count': len(delta),
            'anchor_paths': [row['path'] for row in delta]}


def current_build(gh, base, head, *, build_contract, is_check_key):
    records = []
    for revision in (base, head):
        tree = gh.tree(revision)
        require(all(entry['type'] == 'blob' and entry['mode'] in ('100644', '100755')
                    for entry in tree.values()) and 'binding.gyp' not in tree
                and not any(p in tree for p in build_contract['absent_files']),
                'hn823-current-build')
        require(all(tree.get(p) == {'mode': '100644', 'type': 'blob', 'sha': sha}
                    for p, sha in build_contract['files'].items()), 'hn823-current-build')
        entry = tree.get('package.json')
        require(entry is not None and entry['mode'] == '100644' and entry['type'] == 'blob',
                'hn823-current-build')
        raw = gh._read('git/blobs/' + entry['sha'], 'application/vnd.github.raw+json', 128 * 1024)
        require(type(raw) is bytes and 0 < len(raw) <= 128 * 1024
                and hashlib.sha1(b'blob ' + str(len(raw)).encode() + b'\0' + raw).hexdigest() == entry['sha'],
                'hn823-current-build')
        try:
            raw.decode('utf-8')
        except UnicodeError:
            raise Denied('hn823-current-build') from None
        require(b'\0' not in raw, 'hn823-current-build')
        document = decode(raw, 128 * 1024)
        require(isinstance(document, dict) and isinstance(document.get('scripts'), dict)
                and all(isinstance(value, str) for value in document['scripts'].values()),
                'hn823-current-build')
        scripts = document['scripts']
        require(all(scripts.get(k) == value for k, value in build_contract['scripts'].items())
                and not set(scripts).intersection(build_contract['absent_hooks']), 'hn823-current-build')
        stable = {**document, 'scripts': {k: value for k, value in scripts.items() if not is_check_key(k)}}
        require(digest(stable) == build_contract['package_fields_sha256'], 'hn823-current-build')
        records.append((entry['sha'], sha_bytes(raw)))
    return {'build_contract_sha256': digest(build_contract),
            'before_blob': records[0][0], 'after_blob': records[1][0],
            'before_sha256': records[0][1], 'after_sha256': records[1][1]}


def qualify_binding(gh, base, anchor, reviewed_source_rows, *, build_contract, is_ci_path, is_check_key):
    """Single offline preparation entry; emits no deployment/merge/CI attestation."""
    require(base == REFERENCE_BASE and all(isinstance(value, str) and re.fullmatch(r'[0-9a-f]{40}', value)
                for value in (base, anchor)) and base != anchor, 'hn823-anchor-binding')
    require(reviewed_source_rows == composed_source_rows(gh), 'hn823-reviewed-source')
    qualification = qualify_boundary(gh.tree(base), gh.tree(anchor), reviewed_source_rows, is_ci_path=is_ci_path)
    return {**qualification, 'source_reference_only': True, 'base': base, 'anchor': anchor,
            'build': current_build(gh, base, anchor, build_contract=build_contract, is_check_key=is_check_key)}


def observe(gh, base, head, delta, *, build_contract, is_ci_path, is_check_key):
    bound()
    require(base == BASE, 'hn823-anchor-binding')
    paths, observed_delta = gh.delta(base, head)
    anchor_paths, anchor_delta = gh.delta(base, ANCHOR)
    continuation, _ = ([], digest([])) if head == ANCHOR else gh.delta(ANCHOR, head, allow_empty=True)
    require(observed_delta == delta and set(anchor_paths) == ANCHOR_PATHS
            and anchor_delta == ANCHOR_DELTA and all(is_ci_path(p) for p in continuation)
            and paths == sorted(ANCHOR_PATHS | set(continuation)), 'hn823-reviewed-delta')
    return {'schema': SCHEMA, 'base': base, 'head': head, 'anchor': ANCHOR,
            'delta_sha256': delta, 'anchor_delta_sha256': anchor_delta,
            'anchor_path_count': len(anchor_paths), 'continuation': continuation,
            'build': current_build(gh, base, head, build_contract=build_contract, is_check_key=is_check_key)}


def proof(value, delta, base, candidate, paths, *, build_contract, is_ci_path):
    bound()
    require(isinstance(value, dict) and set(value) == FIELDS and value['schema'] == SCHEMA
            and base == BASE and value['base'] == base and value['head'] == candidate
            and value['anchor'] == ANCHOR and value['delta_sha256'] == delta['delta_sha256']
            and value['anchor_delta_sha256'] == ANCHOR_DELTA
            and type(value['anchor_path_count']) is int and value['anchor_path_count'] == len(ANCHOR_PATHS)
            and isinstance(value['continuation'], list)
            and all(isinstance(p, str) and is_ci_path(p) for p in value['continuation'])
            and value['continuation'] == sorted(set(value['continuation']))
            and paths == sorted(ANCHOR_PATHS | set(value['continuation']))
            and (candidate != ANCHOR or value['continuation'] == [] and delta['delta_sha256'] == ANCHOR_DELTA),
            'backend-sensitive-files')
    build = value['build']
    require(isinstance(build, dict) and set(build) == BUILD_FIELDS
            and build['build_contract_sha256'] == digest(build_contract)
            and all(isinstance(build[k], str) and re.fullmatch(r'[0-9a-f]{40}', build[k])
                    for k in ('before_blob', 'after_blob'))
            and all(isinstance(build[k], str) and re.fullmatch(DIGEST, build[k])
                    for k in ('before_sha256', 'after_sha256')), 'backend-sensitive-files')
    package = delta.get('package_scripts')
    if package is not None:
        # Both independently collected records describe the same actual package
        # blobs. Shapes alone must not allow contradictory build inputs.
        require(isinstance(package, dict) and all(package.get(key) == build[key]
                for key in BUILD_FIELDS), 'backend-sensitive-files')
