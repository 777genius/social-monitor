import { randomUUID } from 'node:crypto';
import { InMemoryMetricsRecorder } from '@social-monitor/platform-metrics';
import type { QueueCommandDelivery, QueueCommandReader } from '@social-monitor/platform-queue';
import { SystemClock, tenantId, workspaceId } from '@social-monitor/shared-kernel';
import type { ScanFailureQueuePort, ScanRetryQueuePort } from '@social-monitor/ingestion/ports';
import type { Client } from 'pg';
import { ScanQueueDrainLoop } from '../../../apps/ingestion-worker/src/scan-queue-drain-loop';
import type { ExecuteScanCommandHandler } from '../../../libs/ingestion/interfaces/queue/execute-scan-command.handler';

type Fixture = { readonly tenant: string; readonly workspace: string; readonly interest: string;
  readonly stale: { readonly binding: string; readonly policy: string };
  readonly healthy: { readonly binding: string; readonly policy: string } };

/** Called only after the caller verifies the private disposable database identity. */
export async function checkRetryPreflightIsolation(client: Client, queue: ScanFailureQueuePort & ScanRetryQueuePort,
  handler: ExecuteScanCommandHandler, fixture: Fixture): Promise<void> {
  const staleJob = randomUUID(), healthyJob = randomUUID();
  const scope = { tenantId: tenantId(fixture.tenant), workspaceId: workspaceId(fixture.workspace) };
  await queue.enqueueRetry({ ...scope, scanJobId: staleJob, interestId: fixture.interest,
    sourceBindingId: fixture.stale.binding, scanPolicyId: fixture.stale.policy, providerKey: 'fake-source',
    sourceQuery: { mode: 'search', query: 'synthetic' }, correlationId: 'synthetic', causationId: 'synthetic',
    attemptNumber: 1, nextAttemptNumber: 2, retryBudget: 3, failureReason: 'synthetic failure' });
  const acquired = await queue.claimRetries({ limit: 100, now: new Date(), visibilityTimeoutSeconds: 300 });
  const stale = acquired.find((entry) => entry.command.scanJobId === staleJob);
  if (stale === undefined) throw new Error('Synthetic retry claim was not acquired');
  await Promise.all(acquired.filter((entry) => entry !== stale).map((entry) => entry.nack({ requeue: true })));
  await client.query("UPDATE scan_failure_queue_entries SET claimed_until=clock_timestamp()-interval '1 second' WHERE scan_job_id=$1", [staleJob]);
  const healthy: QueueCommandDelivery = {
    command: { commandId: healthyJob, commandType: 'ingestion.scan.execute', schemaVersion: 1, correlationId: 'synthetic',
      payload: { ...scope, scanJobId: healthyJob, interestId: fixture.interest, sourceBindingId: fixture.healthy.binding,
        scanPolicyId: fixture.healthy.policy, providerKey: 'fake-source', sourceQuery: { mode: 'search', query: 'synthetic' }, retryBudget: 0 } },
    diagnostics: { redelivered: false, deadLetterCount: 0 },
    ack: jest.fn(async () => undefined), nack: jest.fn(async () => undefined),
  };
  let first = true;
  const reader: QueueCommandReader = { drain: async () => { if (!first) return []; first = false; return [healthy]; } };
  const retries: ScanRetryQueuePort = { claimRetries: async () => [stale] };
  const spy = jest.spyOn(handler, 'handle');
  const loop = new ScanQueueDrainLoop(reader, handler, retries,
    { enabled: true, runOnStart: true, intervalMs: 60_000, limit: 2, concurrency: 2 },
    new InMemoryMetricsRecorder(), new SystemClock());
  try {
    await loop.onModuleInit();
    expect(healthy.ack).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls.map(([command]) => command.payload.scanJobId)).toEqual([healthyJob]);
    const recovered = await queue.claimRetries({ limit: 100, now: new Date(), visibilityTimeoutSeconds: 300 });
    expect(recovered.some((entry) => entry.command.scanJobId === staleJob)).toBe(true);
    await Promise.all(recovered.map((entry) => entry.nack({ requeue: true })));
  } finally {
    await loop.onModuleDestroy();
    spy.mockRestore();
    await client.query('DELETE FROM scan_failure_queue_entries WHERE scan_job_id=$1', [staleJob]);
  }
}
