import { InMemoryMetricsRecorder } from '@social-monitor/platform-metrics';
import { CryptoIdGenerator, FixedClock, tenantId, workspaceId } from '@social-monitor/shared-kernel';
import { InMemoryScanFailureQueueAdapter } from '@social-monitor/ingestion/adapters/queue/in-memory-scan-failure-queue.adapter';
import { PrismaScanFailureQueueAdapter } from '@social-monitor/ingestion/adapters/persistence/prisma/prisma-scan-failure-queue.adapter';
import type { PrismaScanFailureQueueEntryRecord } from '@social-monitor/ingestion/adapters/persistence/prisma/prisma-ingestion-records';
import type { RetryScanCommand, ScanRetryQueuePort, ScanFailureInspectionPort, ScanFailureQueuePort } from '@social-monitor/ingestion/ports';

import { createScanFailureQueueFixture, createScanRetryClaimFixture } from '../../scripts/support/scan-failure-queue-fixture';

const scope = {
  tenantId: tenantId('00000000-0000-7000-8000-000000000101'),
  workspaceId: workspaceId('00000000-0000-7000-8000-000000000102'),
};
const command: RetryScanCommand = {
  ...scope, scanJobId: '00000000-0000-7000-8000-000000000103',
  interestId: 'topic-sandbox', sourceBindingId: 'binding-sandbox', scanPolicyId: 'policy-sandbox',
  providerKey: 'fake-source', sourceQuery: { mode: 'search', query: 'sandbox retries' },
  correlationId: 'correlation-sandbox', causationId: 'causation-sandbox',
  attemptNumber: 1, nextAttemptNumber: 2, retryBudget: 3, failureReason: 'Provider unavailable',
};
type Queue = ScanRetryQueuePort & ScanFailureInspectionPort & ScanFailureQueuePort;
const fixtureTimes = new WeakMap<Queue, { now: Date }>();
const factories: Record<string, () => Queue> = {
  'in-memory': () => new InMemoryScanFailureQueueAdapter(new InMemoryMetricsRecorder()),
  prisma: () => {
    const records: PrismaScanFailureQueueEntryRecord[] = [];
    const scanFailureQueueEntry = createScanFailureQueueFixture(records, new FixedClock(new Date(0)));
    const time = { now: new Date(0) };
    const queue = new PrismaScanFailureQueueAdapter({ scanFailureQueueEntry, $queryRaw: createScanRetryClaimFixture(records, time) }, new InMemoryMetricsRecorder(), new CryptoIdGenerator());
    fixtureTimes.set(queue, time);
    return queue;
  },
};
const claim = (queue: Queue, milliseconds = 0, limit = 5) => {
  const time = fixtureTimes.get(queue);
  if (time !== undefined) time.now = new Date(milliseconds);
  return queue.claimRetries({ now: new Date(milliseconds), limit, visibilityTimeoutSeconds: 300 });
};

describe.each(Object.entries(factories))('%s acknowledged scan retry contract', (_, create) => {
  it('keeps a claimed row durable and unavailable until acknowledged', async () => {
    const queue = create();
    await queue.enqueueRetry(command);
    const deliveries = await claim(queue);
    expect(deliveries.map((delivery) => delivery.command)).toEqual([command]);
    expect(await claim(queue, 1000)).toHaveLength(0);
    await deliveries[0]!.ack();
    expect(await claim(queue, 300_001)).toHaveLength(0);
  });

  it('lets another source run after an older retry is repeatedly returned', async () => {
    const queue = create();
    const healthy = { ...command, scanJobId: '00000000-0000-7000-8000-000000000104',
      sourceBindingId: 'binding-independent' };
    const olderSibling = { ...command, scanJobId: '00000000-0000-7000-8000-000000000105' };
    await queue.enqueueRetry(command);
    await queue.enqueueRetry(olderSibling);
    const blocked = (await claim(queue, 0, 1))[0]!;
    await blocked.nack({ requeue: true });
    await queue.enqueueRetry(healthy);
    const next = (await claim(queue, 1000, 1))[0]!;
    expect(next.command).toEqual(healthy);
    await blocked.ack(); // The returned stale claim cannot acknowledge its successor.
    await next.ack();
    const remaining = await claim(queue, 2000, 2);
    expect(remaining.map((entry) => entry.command.scanJobId).sort())
      .toEqual([command.scanJobId, olderSibling.scanJobId].sort());
    await Promise.all(remaining.map((entry) => entry.ack()));
    expect(await claim(queue, 3000, 1)).toEqual([]);
  });

  it('shares one claimed batch across sources even when one has an older backlog', async () => {
    const queue = create();
    const second = { ...command, scanJobId: '00000000-0000-7000-8000-000000000105' };
    const healthy = { ...command, scanJobId: '00000000-0000-7000-8000-000000000106',
      sourceBindingId: 'binding-independent' };
    await queue.enqueueRetry(command); await queue.enqueueRetry(second); await queue.enqueueRetry(healthy);
    const selected = await claim(queue, 0, 2);
    expect(selected.map((entry) => entry.command.sourceBindingId).sort())
      .toEqual(['binding-independent', 'binding-sandbox']);
    await Promise.all(selected.map((entry) => entry.ack()));
    const rest = await claim(queue, 1000, 2);
    expect(rest).toHaveLength(1);
    await rest[0]!.ack();
  });

  it('keeps a source turn after its claimed delivery is acknowledged', async () => {
    const queue = create();
    const sibling = { ...command, scanJobId: '00000000-0000-7000-8000-000000000107' };
    const healthy = { ...command, scanJobId: '00000000-0000-7000-8000-000000000108',
      sourceBindingId: 'binding-independent' };
    await queue.enqueueRetry(command); await queue.enqueueRetry(sibling);
    const first = (await claim(queue, 0, 1))[0]!;
    expect(first.command.scanJobId).toBe(command.scanJobId);
    await first.ack();
    await queue.enqueueRetry(healthy);
    const second = (await claim(queue, 1000, 1))[0]!;
    expect(second.command.scanJobId).toBe(healthy.scanJobId);
  });

  it('releases work on shutdown and preserves explicit dead letters', async () => {
    const queue = create();
    await queue.enqueueRetry(command);
    const first = (await claim(queue))[0]!;
    await first.nack({ requeue: true });
    const replacement = (await claim(queue, 1000))[0]!;
    expect(replacement.command).toEqual(command);
    await replacement.nack({ requeue: false });
    expect(await claim(queue, 300_001)).toHaveLength(0);
    expect(await queue.listDeadLetters({ ...scope, limit: 5 })).toMatchObject([
      { scanJobId: command.scanJobId, tenantId: command.tenantId, workspaceId: command.workspaceId,
        failureReason: command.failureReason, attemptNumber: command.attemptNumber },
    ]);
    expect(await queue.listDeadLetters({ ...scope, tenantId: tenantId('00000000-0000-7000-8000-000000000999'), limit: 5 })).toEqual([]);
  });

  it('recovers an expired claim and fences stale acknowledgement, release, and renewal', async () => {
    const queue = create();
    await queue.enqueueRetry(command);
    const stale = (await claim(queue))[0]!;
    const current = (await claim(queue, 300_000))[0]!;
    expect(current.command).toEqual(command);
    expect(await stale.renew(new Date(300_001))).toBe(false);
    await stale.ack();
    await stale.nack({ requeue: true });
    await stale.nack({ requeue: false });
    expect(await claim(queue, 300_002)).toHaveLength(0);
    await current.nack({ requeue: true });
    expect(await claim(queue, 300_003)).toHaveLength(1);
    expect(await queue.listDeadLetters({ ...scope, limit: 5 })).toEqual([]);
  });

  it('extends a healthy owner beyond the original expiration', async () => {
    const queue = create();
    await queue.enqueueRetry(command);
    const owner = (await claim(queue))[0]!;
    expect(await owner.renew(new Date(240_000))).toBe(true);
    expect(await claim(queue, 300_001)).toHaveLength(0);
    expect(await owner.renew(new Date(540_000))).toBe(false);
    expect(await claim(queue, 540_000)).toHaveLength(1);
  });

  it('gives simultaneous claimants only one owner', async () => {
    const queue = create();
    await queue.enqueueRetry(command);
    const batches = await Promise.all([claim(queue), claim(queue)]);
    expect(batches.flat()).toHaveLength(1);
  });

  it('records each failure command idempotently during redelivery', async () => {
    const queue = create();
    await queue.enqueueRetry(command);
    await queue.enqueueRetry(command);
    expect(await claim(queue)).toHaveLength(1);
    await queue.deadLetter(command);
    await queue.deadLetter(command);
    expect(await queue.listDeadLetters({ ...scope, limit: 5 })).toHaveLength(1);
  });
});
