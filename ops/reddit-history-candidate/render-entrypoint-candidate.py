"""Render a sandbox-only bootstrap from the hash-pinned historical bootstrap."""
from hashlib import sha256
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / '.operator-input/usr/local/lib/social-monitor/historical-reddit-x/collection-reddit-x-entrypoint.sh'
OUTPUT = ROOT / '.operator-input/host-candidate/collection-reddit-entrypoint.sh'
PIN = '07914246730802ebd151e374a3dd720da8be74ab4a80fb73507f542288697ad0'
IMAGE = 'sha256:51f7a28d480fd506d260a4f6a17a201da54c48ea1588b24af1275aa8969513f9'


def main():
    if SOURCE.is_symlink() or sha256(SOURCE.read_bytes()).hexdigest() != PIN:
        raise ValueError('source pin changed')
    source = SOURCE.read_text()
    common_start = source.index('test -d /var/data/social-monitor/artifacts || exit 78')
    provider_start = source.index('if test "$collection_provider_scope" = five || test "$collection_provider_scope" = reddit-x; then', common_start)
    provider_end = source.index('\nexport NODE_EXTRA_CA_CERTS=', provider_start)
    final_start = source.index('\nif test "$collection_mode" = historical-reddit-x; then', provider_end)
    common = source[common_start:provider_start]
    provider = '''provider_file=/run/secrets/reddit-only-provider.env
test -f "$provider_file" && test ! -L "$provider_file" && test "$(stat -c '%u:%g:%a:%h' "$provider_file")" = 0:0:400:1 || exit 78
provider_size=$(stat -c '%s' "$provider_file")
test "$provider_size" -gt 0 && test "$provider_size" -le 1725 && test "$(wc -l < "$provider_file")" -eq 3 || exit 78
LC_ALL=C tr -d '\\000' < "$provider_file" | cmp -s - "$provider_file" || exit 78
if LC_ALL=C grep -aqv '^[ -~]*$' "$provider_file"; then exit 78; fi
unset REDDIT_APP_CLIENT_ID REDDIT_APP_CLIENT_SECRET REDDIT_APP_USER_AGENT
provider_seen=:
while IFS= read -r provider_line || test -n "$provider_line"; do
  provider_name=${provider_line%%=*}
  case "$provider_name" in REDDIT_APP_CLIENT_ID|REDDIT_APP_CLIENT_SECRET|REDDIT_APP_USER_AGENT) ;; *) exit 78 ;; esac
  provider_value=${provider_line#*=}
  test "$provider_value" != "$provider_line" && test -n "$provider_value" && test "${#provider_value}" -le 512 || exit 78
  case "$provider_seen" in *":$provider_name:"*) exit 78 ;; esac
  provider_seen="$provider_seen$provider_name:"; export "$provider_name=$provider_value"
done < "$provider_file"
test ! -L "$provider_file" && test "$(stat -c '%u:%g:%a:%h' "$provider_file")" = 0:0:400:1 || exit 78
for provider_name in REDDIT_APP_CLIENT_ID REDDIT_APP_CLIENT_SECRET REDDIT_APP_USER_AGENT; do
  case "$provider_seen" in *":$provider_name:"*) ;; *) exit 78 ;; esac
done
unset provider_name provider_value provider_line provider_seen provider_size provider_file
'''
    exports = source[provider_end:final_start]
    front = f'''#!/bin/sh
# Sandbox-only candidate. Production installation is deliberately blocked.
set -eu
test "${{SOCIAL_MONITOR_SANDBOX_FIXTURE:-}}" = 1 || exit 78
test "${{COLLECTION_IMAGE_REF:-}}" = {IMAGE} || exit 78
test "${{COLLECTION_PROVIDER_SCOPE:-}}" = reddit || exit 78
test "$#" -eq 5 && test "$1" = --historical-reddit && test "$2" = --date && test "$4" = --artifact-name || exit 78
case "$3" in 2026-12-19|2026-12-20|2026-12-21|2026-12-22|2026-12-23|2026-12-24|2026-12-25|2026-12-26) ;; *) exit 78 ;; esac
collection_date=$3; artifact_name=$5
test "$collection_date" \\< "$(date -u +%F)" || exit 78
test -z "${{COLLECTION_ARTIFACT_NAME:-}}" || test "$COLLECTION_ARTIFACT_NAME" = "$artifact_name" || exit 78
historical_day=$(printf '%s' "$collection_date" | tr -d -)
printf '%s\\n' "$artifact_name" | grep -Eq "^collection-reddit-${{historical_day}}-[0-9a-f]{{8}}-[0-9a-f]{{4}}-[0-9a-f]{{4}}-[0-9a-f]{{4}}-[0-9a-f]{{12}}$" || exit 78
test ! -e "/var/data/social-monitor/artifacts/$artifact_name" && test ! -L "/var/data/social-monitor/artifacts/$artifact_name" || exit 78
for x_name in $(env | sed -n 's/^\\(X_COLLECTOR_[A-Za-z0-9_]*\\)=.*/\\1/p'); do unset "$x_name"; done
unset x_name
'''
    tail = '''
exec setpriv --reuid=node --regid=node --init-groups --no-new-privs \\
  npm run run:reader-summary-clean-real-day-collection -- --update --date "$collection_date" \\
    --production-scheduled-scope --exact-date-artifact-directory "/var/data/social-monitor/artifacts/$artifact_name" \\
    --allow-historical-provider-collection --reddit-historical-best-effort --providers reddit
'''
    result = front + common + provider + exports + tail
    if OUTPUT.exists() or OUTPUT.is_symlink():
        raise ValueError('candidate already exists')
    OUTPUT.write_text(result)
    OUTPUT.chmod(0o600)
    print(sha256(result.encode()).hexdigest())


if __name__ == '__main__':
    main()
