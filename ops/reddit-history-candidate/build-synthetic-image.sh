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
cp -R ops/reddit-history-candidate/. "$context/ops/reddit-history-candidate/"
docker build --pull=false -f "$context/ops/reddit-history-candidate/Dockerfile.synthetic" -t sm-reddit-synthetic:local "$context"
docker image inspect sm-reddit-synthetic:local --format '{{.Id}}'
