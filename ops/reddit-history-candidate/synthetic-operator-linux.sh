#!/usr/bin/env bash
# Synthetic only: immutable fixture image, pinned native snippets, separate PG,
# and no network. It does not qualify the production operator or watchdog.
set -euo pipefail
cd "$(dirname "$0")/../.."
name="sm-reddit-operator-fixture-$$-$RANDOM"
socket="$name-socket"
fixture="$name-output"
cleanup() { docker rm -f "$name" >/dev/null 2>&1 || :; docker volume rm "$socket" "$fixture" >/dev/null 2>&1 || :; }
trap cleanup EXIT
image=$(docker image inspect sm-reddit-synthetic:local --format '{{.Id}}')
[[ $image =~ ^sha256:[0-9a-f]{64}$ ]]
for path in \
  libs/ingestion/adapters/source/reddit/reddit-historical-best-effort.ts \
  libs/ingestion/adapters/source/reddit/reddit-multi-pass-collector.ts \
  libs/ingestion/adapters/source/reddit/reddit-source.provider.ts \
  libs/ingestion/adapters/source/circuit-breaker-source-fetcher.adapter.ts \
  libs/ingestion/adapters/persistence/prisma/prisma-source-item.repository.ts \
  libs/ingestion/adapters/persistence/prisma/prisma-source-item-batch-writer.ts \
  libs/ingestion/features/execute-scan/execute-scan.use-case.ts \
  libs/ingestion/features/execute-scan/scan-collection-coordinator.ts \
  libs/ingestion/interfaces/source/source-provider-registry.providers.ts \
  libs/ingestion/ports/index.ts \
  libs/ingestion/ports/source-feed-transaction.port.ts \
  scripts/lib/clean-real-day-collection-report.ts \
  scripts/lib/clean-real-day-provider-acquisition.ts \
  scripts/lib/clean-real-day-source-providers.ts \
  scripts/lib/lazy-collection-provider-registry.ts \
  scripts/lib/production-collection-quality-policy.ts \
  scripts/lib/provider-collection-failure.ts \
  scripts/lib/provider-collection-observability.ts \
  scripts/lib/reader-summary-clean-real-day-collection-cli.ts \
  scripts/lib/reddit-historical-atomic-projection.ts \
  scripts/lib/reddit-historical-missing-only.ts \
  scripts/lib/reddit-historical-missing-only.postgres.spec.ts \
  scripts/lib/reader-summary-clean-real-day-collection-artifact.ts \
  scripts/run-reader-summary-clean-real-day-collection.ts \
  ops/reddit-history-candidate/synthetic-operator.py \
  ops/reddit-history-candidate/fixture-report.json \
  ops/reddit-history-candidate/partial-artifact.sh \
  ops/reddit-history-candidate/terminal-proof.sh; do
  local_hash=$(shasum -a 256 "$path" | cut -d' ' -f1)
  image_hash=$(docker run --rm --pull=never --network none --entrypoint sha256sum "$image" "/app/$path" | cut -d' ' -f1)
  [[ $local_hash == "$image_hash" ]] || { echo 'fixture image source mismatch' >&2; exit 1; }
done
docker volume create "$socket" >/dev/null
docker volume create "$fixture" >/dev/null
docker run -d --pull=never --network none --name "$name" -e POSTGRES_PASSWORD=fixture \
  --mount "type=volume,src=$socket,dst=/var/run/postgresql" postgres:18-alpine >/dev/null
for i in $(seq 1 40); do docker exec "$name" pg_isready -U postgres >/dev/null 2>&1 && break; sleep 1; done
docker exec "$name" pg_isready -U postgres >/dev/null
docker exec "$name" psql -X -v ON_ERROR_STOP=1 -U postgres -d postgres -c "CREATE ROLE fixture_reddit NOLOGIN VALID UNTIL '2000-01-01'" >/dev/null
docker exec "$name" createdb -U postgres test_reddit
docker exec "$name" psql -X -v ON_ERROR_STOP=1 -U postgres -d postgres -c 'GRANT CREATE ON DATABASE test_reddit TO fixture_reddit' >/dev/null
docker run --rm --pull=never --network none --read-only --tmpfs /tmp:rw,nosuid,nodev \
  --mount "type=bind,src=$PWD/node_modules,dst=/app/node_modules,readonly" \
  --mount "type=bind,src=$PWD/.operator-input/usr/local/sbin/social-monitor-posts-generation-fence,dst=/snapshot/fence,readonly" \
  --mount "type=bind,src=$PWD/.operator-input/usr/local/sbin/social-monitor-posts-once,dst=/snapshot/router,readonly" \
  --mount "type=volume,src=$socket,dst=/var/run/postgresql" \
  --mount "type=volume,src=$fixture,dst=/fixture" \
  -e SM_FIXTURE_ONLY=1 -e PGHOST=/var/run/postgresql "$image" python3 ops/reddit-history-candidate/synthetic-operator.py
evidence=$(mktemp ops/reddit-history-candidate/synthetic-operator-evidence.XXXXXX)
docker run --rm --pull=never --network none --read-only \
  --mount "type=volume,src=$fixture,dst=/fixture,readonly" --entrypoint python3 "$image" -c '
import hashlib,json,pathlib,sys
p=pathlib.Path("/fixture"); state=(p/"record/state").read_bytes(); proof=(p/"record/completion-proof").read_text()
artifact=p/"collection-reddit-20261219-00000000-0000-4000-8000-000000000001/reader-summary-clean-real-day-collection.2026-12-19.v1.json"
sh=hashlib.sha256(state).hexdigest(); ah=hashlib.sha256(artifact.read_bytes()).hexdigest()
assert proof==f"sha256={sh} artifact_sha256={ah}\n"
print(json.dumps({"kind":"SYNTHETIC_ONLY", "fixtureImage":sys.argv[1], "state":state.decode().strip(),
 "stateSha256":sh,"artifactSha256":ah,"proofVerified":True,"network":"none",
 "nativeLockProbe":"separate process blocked while held and acquired after release",
 "limitations":["fixture provider and persistence clients","watchdog and container checks simulated","native admission not exercised","dependencies mounted read-only"]},sort_keys=True))
' "$image" > "$evidence"
printf 'Evidence %s\n' "$evidence"
printf 'Synthetic image %s\n' "$image"
