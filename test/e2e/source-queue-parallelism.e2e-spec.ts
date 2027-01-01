import { useSourceIsolationTestEnvironment } from './support/source-isolation-test-env';
import { Test } from '@nestjs/testing';
import { InMemoryMetricsRecorder } from '@social-monitor/platform-metrics';
import { SystemClock, tenantId, workspaceId } from '@social-monitor/shared-kernel';
import type { QueueCommandDelivery } from '@social-monitor/platform-queue';
import { IngestionWorkerModule } from '../../apps/ingestion-worker/src/ingestion-worker.module';
import { ScanQueueDrainLoop } from '../../apps/ingestion-worker/src/scan-queue-drain-loop';
import { InMemoryFeedItemReadRepository } from '../../libs/feed/adapters/persistence/in-memory-feed-item-read.repository';
import { InMemoryScanCursorRepository } from '../../libs/ingestion/adapters/persistence/in-memory-scan-cursor.repository';
import { RegistrySourceFetcherAdapter } from '../../libs/ingestion/adapters/source/registry-source-fetcher.adapter';
import { ExecuteScanCommandHandler } from '../../libs/ingestion/interfaces/queue/execute-scan-command.handler';
import type { FetchSourceItemsCommand, SourceFetcherPort } from '../../libs/ingestion/ports';
import { deterministicTestUuid } from './support/deterministic-test-uuid';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

let restoreSourceIsolationEnvironment: (() => void) | undefined;
let isolatedFetch: jest.SpiedFunction<typeof globalThis.fetch> | undefined;
beforeEach(() => {
  restoreSourceIsolationEnvironment = useSourceIsolationTestEnvironment();
  try { isolatedFetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network in synthetic test')); }
  catch (error) { restoreSourceIsolationEnvironment(); throw error; }
});
afterEach(() => {
  try { expect(isolatedFetch).not.toHaveBeenCalled(); }
  finally {
    try { isolatedFetch?.mockRestore(); } finally { restoreSourceIsolationEnvironment?.(); }
  }
});

it('delivers a healthy source while another source is stalled in the same queue batch', async () => {
  const waiting = deferred(), release = deferred(), healthyAck = deferred();
  const starts: string[] = [];
  const fetcher: SourceFetcherPort = { async fetch(command: FetchSourceItemsCommand) {
    starts.push(command.scanJobId);
    if (command.scanJobId === 'job-a') { waiting.resolve(); await release.promise; }
    return { items: [{ externalId: command.scanJobId, canonicalUrl: `https://example.test/${command.scanJobId}`,
      title: 'Synthetic post', body: 'Synthetic body', publishedAt: new Date('2026-12-05T10:00:00Z') }],
    nextCursor: `cursor-${command.scanJobId}`, warnings: [] };
  } };
  const moduleRef = await Test.createTestingModule({ imports: [IngestionWorkerModule] })
    .overrideProvider(RegistrySourceFetcherAdapter).useValue(fetcher).compile();
  await moduleRef.init();
  const scope = { tenantId: tenantId(deterministicTestUuid('queue-isolation-tenant')),
    workspaceId: workspaceId(deterministicTestUuid('queue-isolation-workspace')) };
  const delivery = (binding: string, job: string): QueueCommandDelivery => ({
    command: { commandId: job, commandType: 'ingestion.scan.execute', schemaVersion: 1, correlationId: `correlation-${job}`,
      payload: { ...scope, scanJobId: job, interestId: 'interest-fixture', sourceBindingId: binding,
        scanPolicyId: `policy-${binding}`, providerKey: 'fake-source', sourceQuery: { mode: 'search', query: 'synthetic' }, retryBudget: 0 } },
    diagnostics: { redelivered: false, deadLetterCount: 0 },
    ack: jest.fn(async () => { if (job === 'job-b') healthyAck.resolve(); }), nack: jest.fn(async () => undefined),
  });
  const a = delivery('source-a', 'job-a'), a2 = delivery('source-a', 'job-a2'), b = delivery('source-b', 'job-b');
  const queue = { drain: jest.fn().mockResolvedValueOnce([a, a2]).mockResolvedValueOnce([b]) };
  const retries = { claimRetries: jest.fn(async () => []) };
  const loop = new ScanQueueDrainLoop(queue, moduleRef.get(ExecuteScanCommandHandler), retries as never,
    { enabled: true, runOnStart: true, intervalMs: 60_000, limit: 3, concurrency: 2 },
    new InMemoryMetricsRecorder(), new SystemClock());
  const started = loop.onModuleInit();
  let timeout: NodeJS.Timeout | undefined;
  try {
    await waiting.promise;
    const deadline = new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('Healthy source stalled')), 5_000); });
    await Promise.race([healthyAck.promise, deadline]);
    expect(starts).toEqual(['job-a', 'job-b']);
    expect(a.ack).not.toHaveBeenCalled();
    const cursor = moduleRef.get(InMemoryScanCursorRepository);
    expect(await cursor.findBySourceBinding({ ...scope, sourceBindingId: 'source-b', providerKey: 'fake-source' }))
      .toMatchObject({ cursor: 'cursor-job-b' });
    expect((await moduleRef.get(InMemoryFeedItemReadRepository).list({ ...scope, interestId: 'interest-fixture', limit: 10 })).items).toHaveLength(1);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
    release.resolve();
    await started;
    await loop.onModuleDestroy();
    await moduleRef.close();
  }
  expect(starts).toEqual(['job-a', 'job-b', 'job-a2']);
  expect(a2.ack).toHaveBeenCalledTimes(1);
});
