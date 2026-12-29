#!/bin/bash
# Runs only inside a disposable networkless container; npm and setpriv are fakes.
set -euo pipefail
test "${SOCIAL_MONITOR_SANDBOX_FIXTURE:-}" = 1
mkdir -p /tmp/fake-bin /run/secrets /var/data/social-monitor/artifacts
cat > /tmp/fake-bin/setpriv <<'SH'
#!/bin/sh
shift 4
exec "$@"
SH
cat > /tmp/fake-bin/npm <<'SH'
#!/bin/sh
set -eu
test "${X_COLLECTOR_ENABLED+x}" != x && test "${X_COLLECTOR_GRPC_ADDRESS+x}" != x && test "${X_COLLECTOR_SERVICE_TOKEN+x}" != x && test "${X_COLLECTOR_FUTURE+x}" != x
test "$*" = 'run run:reader-summary-clean-real-day-collection -- --update --date 2026-12-19 --production-scheduled-scope --exact-date-artifact-directory /var/data/social-monitor/artifacts/collection-reddit-20261219-00000000-0000-4000-8000-000000000001 --allow-historical-provider-collection --reddit-historical-best-effort --providers reddit'
mkdir -p /var/data/social-monitor/artifacts/collection-reddit-20261219-00000000-0000-4000-8000-000000000001
cp /tmp/fixture/ops/reddit-history-candidate/fixture-report.json /var/data/social-monitor/artifacts/collection-reddit-20261219-00000000-0000-4000-8000-000000000001/reader-summary-clean-real-day-collection.2026-12-19.v1.json
exit 1
SH
chmod 755 /tmp/fake-bin/npm /tmp/fake-bin/setpriv
export PATH=/tmp/fake-bin:$PATH
printf '%064d\n' 0 > /run/secrets/postgres-collection-password
printf '%064d\n' 0 > /run/secrets/rabbitmq-password
printf '%044d\n' 0 > /run/secrets/source-credential-key
printf '%s\n' 'SOURCE_CONFIG_ENCRYPTION_KEY=fixture' 'SOURCE_CONFIG_ENCRYPTION_KEY_ID=fixture' 'SOCIAL_MONITOR_OIDC_ISSUER=fixture' 'SOCIAL_MONITOR_OIDC_AUDIENCE=fixture' 'SOCIAL_MONITOR_OIDC_JWKS_JSON=fixture' > /run/secrets/source-production-handoff.env
printf '%s\n' 'REDDIT_APP_CLIENT_ID=fixture' 'REDDIT_APP_CLIENT_SECRET=fixture' 'REDDIT_APP_USER_AGENT=fixture' > /run/secrets/reddit-only-provider.env
chmod 400 /run/secrets/reddit-only-provider.env
printf '%s\n' '-----BEGIN CERTIFICATE-----' '-----END CERTIFICATE-----' > /run/postgres-ca.crt
export COLLECTION_IMAGE_REF=sha256:51f7a28d480fd506d260a4f6a17a201da54c48ea1588b24af1275aa8969513f9 COLLECTION_PROVIDER_SCOPE=reddit X_COLLECTOR_ENABLED=1 X_COLLECTOR_GRPC_ADDRESS=fixture X_COLLECTOR_SERVICE_TOKEN=fixture X_COLLECTOR_FUTURE=fixture
artifact=collection-reddit-20261219-00000000-0000-4000-8000-000000000001
chmod 600 /run/secrets/reddit-only-provider.env
printf '%s\n' 'REDDIT_APP_CLIENT_ID=fixture' 'REDDIT_APP_CLIENT_SECRET=fixture' 'X_COLLECTOR_SERVICE_TOKEN=fixture' > /run/secrets/reddit-only-provider.env
chmod 400 /run/secrets/reddit-only-provider.env
set +e
sh .operator-input/host-candidate/collection-reddit-entrypoint.sh --historical-reddit --date 2026-12-19 --artifact-name "$artifact"
rc=$?
set -e
test "$rc" = 78 && test ! -e "/var/data/social-monitor/artifacts/$artifact"
chmod 600 /run/secrets/reddit-only-provider.env
printf '%s\n' 'REDDIT_APP_CLIENT_ID=fixture' 'REDDIT_APP_CLIENT_SECRET=fixture' 'REDDIT_APP_USER_AGENT=fixture' > /run/secrets/reddit-only-provider.env
chmod 400 /run/secrets/reddit-only-provider.env
set +e
sh .operator-input/host-candidate/collection-reddit-entrypoint.sh --historical-reddit --date 2026-12-19 --artifact-name "$artifact"
rc=$?
set -e
test "$rc" = 1
path="/var/data/social-monitor/artifacts/$artifact/reader-summary-clean-real-day-collection.2026-12-19.v1.json"
source ops/reddit-history-candidate/partial-artifact.sh
source ops/reddit-history-candidate/terminal-proof.sh
# Synthetic interface stub only; production has no qualified verifier yet.
reddit_receipt_verify() { [[ "$1 $2 $3 $4" == '00000000-0000-4000-8000-000000000001 2026-12-19 1 1' ]] && printf verified; }
reddit_best_effort_artifact "$path" 2026-12-19
printf 'COMPLETED_PARTIAL mode=historical-reddit date=2026-12-19 artifact=%s collector_exit=1 exit=0 before=1,1 after=2,2\n' "$artifact" > /tmp/state
printf 'sha256=%s artifact_sha256=%s\n' "$(sha256sum /tmp/state | cut -d' ' -f1)" "$(sha256sum "$path" | cut -d' ' -f1)" > /tmp/proof
reddit_best_effort_terminal_proof /tmp/state /tmp/proof "$path" 2026-12-19
printf '%s\n' 'sandbox bootstrap to synthetic partial proof passed; npm and setpriv were mocked'
