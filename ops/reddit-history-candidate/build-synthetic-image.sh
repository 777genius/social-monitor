#!/usr/bin/env bash
# Positively selected source only; no operator input, credentials or worktree metadata.
set -euo pipefail
cd "$(dirname "$0")/../.."
context=$(mktemp -d /tmp/sm-reddit-image.XXXXXX)
cleanup() { rm -rf "$context"; }
trap cleanup EXIT
cp package.json package-lock.json tsconfig.json jest.config.ts "$context/"
mkdir -p "$context/test"
cp test/tsconfig.jest.json "$context/test/"
cp -R apps libs scripts prisma "$context/"
mkdir -p "$context/ops/reddit-history-candidate"
for file in Dockerfile.synthetic synthetic-operator.py partial-artifact.sh terminal-proof.sh native-writer-guard.sh fixture-report.json render-preclaim-candidate.py; do
  cp "ops/reddit-history-candidate/$file" "$context/ops/reddit-history-candidate/$file"
done
docker build --pull=false -f "$context/ops/reddit-history-candidate/Dockerfile.synthetic" -t sm-reddit-synthetic:local "$context"
docker image inspect sm-reddit-synthetic:local --format '{{.Id}}'
