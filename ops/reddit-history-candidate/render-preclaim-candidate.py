"""Produce a deliberately non-deployable, hash-pinned host policy candidate.

The router remains fail-closed. No production path is modified or consumed.
"""
from hashlib import sha256
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / '.operator-input/usr/local/sbin'
OUTPUT = ROOT / '.operator-input/host-candidate'
PINS = {
    'social-monitor-posts-once': '52877564ae27b32a253f842e6afc7d70c13e70740f06f09ee69550bb7eb73b1b',
    'social-monitor-posts-history-preclaim.sh': '294531377ce6a828d7da36d27675afc7dfe3289f1a7112882dfb7cf80a512c49',
    'social-monitor-posts-provider-policy.sh': '0bdcf96acec5c7b3e4eb13cdcc16114e983a8abb03f1897b86fb649a4f24bf43',
    'social-monitor-posts-historical-scope.sh': '0c7ce1cf46e8b9391c43b150fafa05b859e49498f37a6f144bfe6a6886218f17',
}


def replace_exact(text, old, new, count=1):
    if text.count(old) != count:
        raise ValueError('source anchor changed')
    return text.replace(old, new)


def main():
    original = {}
    for name, pin in PINS.items():
        path = SOURCE / name
        if path.is_symlink() or not path.is_file():
            raise ValueError('unsafe source')
        data = path.read_bytes()
        if sha256(data).hexdigest() != pin:
            raise ValueError('source pin changed')
        original[name] = data.decode()
    router = replace_exact(original['social-monitor-posts-once'],
        '  historical-hn-rss)\n',
        '  historical-reddit) echo "SANDBOX_CANDIDATE_NOT_QUALIFIED" >&2; exit 78 ;;\n  historical-hn-rss)\n')
    policy = replace_exact(original['social-monitor-posts-provider-policy.sh'],
        '  if [[ $artifact_mode == historical-x-late ]]; then\n',
        '  if [[ $artifact_mode == historical-reddit ]]; then\n'
        '    [[ $coverage == partial ]] || return 1\n'
        '    artifact_path=$(artifact_path "$artifact_name" "$artifact_day") || return 1\n'
        '    reddit_best_effort_artifact "$artifact_path" "$artifact_day"; return $?\n'
        '  fi\n  if [[ $artifact_mode == historical-x-late ]]; then\n')
    preclaim = original['social-monitor-posts-history-preclaim.sh']
    old = '( $previous_mode == historical-hn-rss || $previous_mode == historical-reddit-x || $previous_mode == historical-x-late )'
    new = '( $previous_mode == historical-hn-rss || $previous_mode == historical-reddit-x || $previous_mode == historical-x-late || $previous_mode == historical-reddit )'
    preclaim = replace_exact(preclaim, old, new, 3)
    scope = replace_exact(original['social-monitor-posts-historical-scope.sh'],
        '    historical-reddit-x) want=\'["reddit","x-twitter"]\' ;;\n',
        '    historical-reddit-x) want=\'["reddit","x-twitter"]\' ;;\n'
        '    historical-reddit) want=\'["reddit"]\' ;;\n')
    OUTPUT.mkdir(mode=0o700, parents=True, exist_ok=True)
    for name, text in {
        'social-monitor-posts-once': router,
        'social-monitor-posts-provider-policy.sh': policy,
        'social-monitor-posts-history-preclaim.sh': preclaim,
        'social-monitor-posts-historical-scope.sh': scope,
    }.items():
        path = OUTPUT / name
        if path.exists() or path.is_symlink():
            raise ValueError('candidate already exists; do not overwrite')
        path.write_text(text)
        path.chmod(0o600)
        print(name, sha256(text.encode()).hexdigest())


if __name__ == '__main__':
    main()
