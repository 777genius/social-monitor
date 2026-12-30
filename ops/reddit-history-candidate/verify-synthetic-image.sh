#!/usr/bin/env bash
# Verify fixture source bytes only; not production qualification.
set -euo pipefail
cd "$(dirname "$0")/../.."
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
  ops/reddit-history-candidate/render-preclaim-candidate.py \
  ops/reddit-history-candidate/fixture-report.json \
  ops/reddit-history-candidate/partial-artifact.sh \
  ops/reddit-history-candidate/native-writer-guard.sh \
  ops/reddit-history-candidate/terminal-proof.sh; do
  local_hash=$(shasum -a 256 "$path" | cut -d' ' -f1)
  image_hash=$(docker run --rm --pull=never --network none --entrypoint sha256sum "$image" "/app/$path" | cut -d' ' -f1)
  [[ $local_hash == "$image_hash" ]] || { echo 'fixture image source mismatch' >&2; exit 1; }
done
printf "Synthetic image sources verified: %s\n" "$image"
