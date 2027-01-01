import { resolveIngestionScanQueueDrainLoopOptions } from './ingestion-worker-provider-tokens';
import type { QueueCommandDelivery } from './scan-command-queue-reader';
import { runSourceScopedDeliveries } from './scan-delivery-source-scheduler';

function delivery(binding: string): QueueCommandDelivery {
  return { command: { commandId: binding, commandType: 'ingestion.scan.execute', schemaVersion: 1,
    correlationId: 'synthetic', payload: { tenantId: 'TENANT', workspaceId: 'workspace', sourceBindingId: binding } },
  diagnostics: { redelivered: false, deadLetterCount: 0 }, ack: async () => undefined, nack: async () => undefined };
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

it('starts another source while the first is held and serializes the same binding', async () => {
  const a = delivery('SOURCE-A'), again = delivery('source-a'), b = delivery('source-b');
  const hold = deferred(), bDone = deferred();
  const started: QueueCommandDelivery[] = [];
  const run = runSourceScopedDeliveries([a, again, b], 2, async (item) => {
    started.push(item);
    if (item === a) await hold.promise;
    if (item === b) bDone.resolve();
  });
  try {
    await bDone.promise;
    expect(started).toEqual([a, b]);
  } finally { hold.resolve(); await run; }
  expect(started).toEqual([a, b, again]);
});

it('stops starting deliveries on settlement failure, waits for in-flight work, and preserves the failure', async () => {
  const a = delivery('a'), b = delivery('b'), c = delivery('c');
  const hold = deferred(), entered = deferred(), failed = deferred();
  const started: QueueCommandDelivery[] = [];
  const run = runSourceScopedDeliveries([a, b, c], 2, async (item) => {
    started.push(item);
    if (item === a) { await entered.promise; failed.resolve(); throw new Error('synthetic settlement failure'); }
    if (item === b) { entered.resolve(); await hold.promise; }
  });
  await failed.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(started).toEqual([a, b]);
  hold.resolve();
  await expect(run).rejects.toThrow('synthetic settlement failure');
});

it('keeps concurrency disabled by default and rejects out-of-range configuration', () => {
  expect(resolveIngestionScanQueueDrainLoopOptions({ NODE_ENV: 'test' }).concurrency).toBe(1);
  expect(resolveIngestionScanQueueDrainLoopOptions({ INGESTION_SCAN_QUEUE_DRAIN_CONCURRENCY: '2' }).concurrency).toBe(2);
  expect(() => resolveIngestionScanQueueDrainLoopOptions({ INGESTION_SCAN_QUEUE_DRAIN_CONCURRENCY: '5' })).toThrow();
});
