#!/usr/bin/env bash
# Disposable PostgreSQL and Node containers; neither has network access.
set -euo pipefail
cd "$(dirname "$0")/../.."
name="sm-reddit-pg-fixture-$$-$RANDOM"
volume="$name-socket"
cleanup() { docker rm -f "$name" >/dev/null 2>&1 || :; docker volume rm "$volume" >/dev/null 2>&1 || :; }
trap cleanup EXIT
docker volume create "$volume" >/dev/null
docker run -d --pull=never --network none --name "$name" -e POSTGRES_PASSWORD=social_monitor_local_password \
  --mount "type=volume,src=$volume,dst=/var/run/postgresql" postgres:18-alpine >/dev/null
for i in $(seq 1 40); do docker exec "$name" pg_isready -U postgres >/dev/null 2>&1 && break; sleep 1; done
docker exec "$name" pg_isready -U postgres >/dev/null
docker exec "$name" createdb -U postgres test_reddit
docker run --rm --pull=never --network none \
  --mount "type=bind,src=$PWD,dst=/app,readonly" \
  --mount "type=volume,src=$volume,dst=/var/run/postgresql" -w /app \
  -e 'INGESTION_CAPTURE_TEST_DATABASE_URL=postgresql://postgres:social_monitor_local_password@localhost/test_reddit?host=/var/run/postgresql' \
  node:24-bookworm-slim node node_modules/jest/bin/jest.js --config jest.config.ts --runInBand \
  --runTestsByPath scripts/lib/reddit-historical-missing-only.postgres.spec.ts
