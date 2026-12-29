#!/usr/bin/env bash
# Isolated synthetic PostgreSQL only; creates and deletes its own container.
set -euo pipefail
cd "$(dirname "$0")/../.."
name="sm-reddit-receipt-test-$(python3 -c 'import secrets; print(secrets.token_hex(16))')"
database="test_reddit_receipt_$(python3 -c 'import secrets; print(secrets.token_hex(16))')"
container=
cleanup() { [[ -z $container ]] || docker rm -f "$container" >/dev/null 2>&1 || :; }
trap cleanup EXIT
container=$(docker run -d --pull=never --network none --name "$name" --label social-monitor.receipt.fixture=1 -e POSTGRES_PASSWORD=fixture postgres:18-alpine)
[[ $container =~ ^[a-f0-9]{64}$ ]]
for _ in $(seq 1 40); do
  if docker exec "$container" pg_isready -U postgres >/dev/null 2>&1; then break; fi
  sleep 1
done
docker exec "$container" pg_isready -U postgres >/dev/null
docker exec "$container" createdb -U postgres "$database"
docker exec -i "$container" psql -X -v ON_ERROR_STOP=1 -U postgres -d "$database" < ops/reddit-history-candidate/sandbox-receipt.sql >/dev/null
docker exec -i "$container" psql -X -v ON_ERROR_STOP=1 -U postgres -d "$database" < ops/reddit-history-candidate/sandbox-receipt-test.sql >/dev/null
docker exec -i "$container" psql -X -v ON_ERROR_STOP=1 -U postgres -d "$database" < ops/reddit-history-candidate/sandbox-current-guard.sql >/dev/null
docker exec -i "$container" psql -X -v ON_ERROR_STOP=1 -U postgres -d "$database" < ops/reddit-history-candidate/native-writer-guard-fixture.sql >/dev/null
python3 ops/reddit-history-candidate/native-writer-guard-test.py --docker "$container" "$database"
printf 'Synthetic receipt attribution passed on PostgreSQL 18\n'
