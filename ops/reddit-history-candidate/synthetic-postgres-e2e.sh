#!/bin/bash
set -euo pipefail
root=$(mktemp -d /tmp/sm-reddit-pg.XXXXXX)
cleanup() { /opt/homebrew/opt/postgresql@17/bin/pg_ctl -D "$root/data" -m immediate stop >/dev/null 2>&1 || :; rm -rf "$root"; }
trap cleanup EXIT
/opt/homebrew/opt/postgresql@17/bin/initdb -D "$root/data" -A trust --no-instructions >/dev/null
/opt/homebrew/opt/postgresql@17/bin/pg_ctl -D "$root/data" -l "$root/log" -o "-k $root -c listen_addresses=''" start >/dev/null
/opt/homebrew/opt/postgresql@17/bin/createdb -h "$root" test_reddit
INGESTION_CAPTURE_TEST_DATABASE_URL="postgresql://localhost/test_reddit?host=$root" PATH="$PWD/.operator-input/bin:$PATH" /opt/homebrew/bin/node --experimental-vm-modules node_modules/jest/bin/jest.js --config jest.config.ts --runInBand --runTestsByPath scripts/lib/reddit-historical-missing-only.postgres.spec.ts
