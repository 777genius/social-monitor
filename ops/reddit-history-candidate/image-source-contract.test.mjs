import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

test('sandbox overlay includes the historical recovery runtime and its execution boundary', () => {
  const dockerfile = readFileSync('ops/reddit-history-candidate/Dockerfile', 'utf8');
  const runner = readFileSync('ops/reddit-history-candidate/verify-synthetic-image.sh', 'utf8');
  const copies = new Map();
  for (const line of dockerfile.split('\n')) {
    const match = /^COPY --chmod=0644 (\S+) (\S+)$/.exec(line);
    if (match) {
      assert.equal(copies.has(match[1]), false, `duplicate source ${match[1]}`);
      copies.set(match[1], match[2]);
    }
  }
  for (const source of [
    'libs/ingestion/adapters/persistence/prisma/prisma-source-item-batch-writer.ts',
    'libs/ingestion/adapters/persistence/prisma/prisma-source-item.repository.ts',
    'libs/ingestion/adapters/source/circuit-breaker-source-fetcher.adapter.ts',
    'libs/ingestion/adapters/source/reddit/reddit-historical-best-effort.ts',
    'libs/ingestion/adapters/source/reddit/reddit-multi-pass-collector.ts',
    'libs/ingestion/adapters/source/reddit/reddit-source.provider.ts',
    'libs/ingestion/features/execute-scan/execute-scan.use-case.ts',
    'libs/ingestion/features/execute-scan/scan-collection-coordinator.ts',
    'libs/ingestion/interfaces/source/source-provider-registry.providers.ts',
    'libs/ingestion/ports/index.ts',
    'libs/ingestion/ports/source-feed-transaction.port.ts',
    'scripts/lib/clean-real-day-collection-report.ts',
    'scripts/lib/clean-real-day-provider-acquisition.ts',
    'scripts/lib/clean-real-day-source-providers.ts',
    'scripts/lib/lazy-collection-provider-registry.ts',
    'scripts/lib/production-collection-quality-policy.ts',
    'scripts/lib/provider-collection-failure.ts',
    'scripts/lib/provider-collection-observability.ts',
    'scripts/lib/reader-summary-clean-real-day-collection-artifact.ts',
    'scripts/lib/reader-summary-clean-real-day-collection-cli.ts',
    'scripts/lib/reddit-historical-atomic-projection.ts',
    'scripts/lib/reddit-historical-missing-only.ts',
    'scripts/run-reader-summary-clean-real-day-collection.ts',
  ]) {
    assert.ok(existsSync(source), `missing source ${source}`);
    assert.equal(copies.get(source), `/app/${source}`, `missing or misplaced overlay ${source}`);
    assert.ok(runner.includes(`  ${source} \\\n`), `fixture runner does not verify ${source}`);
  }
  assert.ok(readFileSync('ops/reddit-history-candidate/synthetic-operator-linux.sh', 'utf8')
    .includes('bash ops/reddit-history-candidate/verify-synthetic-image.sh'));
  assert.ok(runner.includes('  ops/reddit-history-candidate/render-preclaim-candidate.py \\\n'));
  assert.ok(runner.includes('  ops/reddit-history-candidate/native-writer-guard.sh \\\n'));
  const operator = readFileSync('ops/reddit-history-candidate/synthetic-operator.py', 'utf8');
  assert.ok(operator.includes('renderer.prepare_reddit_cleanup(source)'));
  assert.ok(operator.includes("'--testNamePattern', '^persists a new fixture item through the insert-only repository and feed projection$'"));
  assert.ok(!operator.includes('cleanup.replace(old,'));
});
