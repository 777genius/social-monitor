import { randomUUID } from 'node:crypto';
import { FixedClock, tenantId, workspaceId } from '@social-monitor/shared-kernel';
import type { StructuredLogger } from '@social-monitor/platform-logging';
import type { ScanFailureQueuePort, ScanRetryQueuePort } from '@social-monitor/ingestion/ports';
import type { Client } from 'pg';
import { ScanRetryDeliveryBatch } from '../../../apps/ingestion-worker/src/scan-retry-delivery-batch';

type Fixture = { readonly tenant: string; readonly workspace: string; readonly interest: string;
  readonly a: { readonly binding: string; readonly policy: string };
  readonly b: { readonly binding: string; readonly policy: string } };

/** Called only after the caller verifies the private disposable database identity. */
export async function checkRetryRenewalIsolation(client: Client, queue: ScanFailureQueuePort & ScanRetryQueuePort,
  fixture: Fixture): Promise<void> {
  const aJob = randomUUID(), bJob = randomUUID(), now = new Date();
  for (const [source, job] of [[fixture.a, aJob], [fixture.b, bJob]] as const) {
    await queue.enqueueRetry({ tenantId: tenantId(fixture.tenant), workspaceId: workspaceId(fixture.workspace),
      scanJobId: job, interestId: fixture.interest, sourceBindingId: source.binding, scanPolicyId: source.policy,
      providerKey: 'fake-source', sourceQuery: { mode: 'search', query: 'synthetic' },
      correlationId: 'synthetic', causationId: 'synthetic', attemptNumber: 1, nextAttemptNumber: 2,
      retryBudget: 3, failureReason: 'synthetic failure' });
  }
  const claims = await queue.claimRetries({ limit: 100, now, visibilityTimeoutSeconds: 300 });
  const first = claims.find((entry) => entry.command.scanJobId === aJob);
  const second = claims.find((entry) => entry.command.scanJobId === bJob);
  if (first === undefined || second === undefined) throw new Error('Synthetic retry claims were not acquired');
  await Promise.all(claims.filter((entry) => entry !== first && entry !== second).map((entry) => entry.nack({ requeue: true })));
  const logger: StructuredLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };
  let markFirst!: () => void, markSecond!: (owned: boolean) => void, markReleased!: () => void;
  const secondReleased = new Promise<void>((resolve) => { markReleased = resolve; });
  const firstStarted = new Promise<void>((resolve) => { markFirst = resolve; });
  const secondRenewed = new Promise<boolean>((resolve) => { markSecond = resolve; });
  let firstFinished = false;
  let batch: ScanRetryDeliveryBatch | undefined;
  let cleanup: Promise<void> | undefined;
  let timeout: NodeJS.Timeout | undefined;
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM scan_failure_queue_entries WHERE scan_job_id=$1 FOR UPDATE', [aJob]);
    batch = new ScanRetryDeliveryBatch([
      { ...first, renew: async (date) => { markFirst(); try { return await first.renew(date); } finally { firstFinished = true; } } },
      { ...second, renew: async (date) => { const owned = await second.renew(date); markSecond(owned); return owned; },
        nack: async (params) => { await second.nack(params); markReleased(); } },
    ], new FixedClock(new Date(now.getTime() + 60_000)), logger, 100);
    await firstStarted;
    const deadline = new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('Healthy retry renewal stalled')), 4_000); });
    expect(await Promise.race([secondRenewed, deadline])).toBe(true);
    expect(firstFinished).toBe(false);
    const result = await client.query("SELECT claimed_until > clock_timestamp() + interval '290 seconds' AS renewed FROM scan_failure_queue_entries WHERE scan_job_id=$1", [bJob]);
    expect(result.rows).toEqual([{ renewed: true }]);
    cleanup = batch.releaseUnsettled();
    await Promise.race([secondReleased, deadline]);
    const released = await client.query('SELECT claimed_until FROM scan_failure_queue_entries WHERE scan_job_id=$1', [bJob]);
    expect(released.rows[0].claimed_until).toBeNull();
    expect(firstFinished).toBe(false);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
    await client.query('ROLLBACK');
    if (batch !== undefined) await (cleanup ?? batch.releaseUnsettled());
    else await Promise.all([first.nack({ requeue: true }), second.nack({ requeue: true })]);
  }
  try {
    const reclaimed = await queue.claimRetries({ limit: 100, now: new Date(now.getTime() + 60_000), visibilityTimeoutSeconds: 300 });
    const replacement = reclaimed.find((entry) => entry.command.scanJobId === bJob);
    if (replacement === undefined) throw new Error('Synthetic retry was not reclaimed');
    expect(await second.renew(new Date(now.getTime() + 60_000))).toBe(false);
    await second.ack();
    expect(await replacement.renew(new Date(now.getTime() + 60_000))).toBe(true);
    await Promise.all(reclaimed.map((entry) => entry.nack({ requeue: true })));
  } finally {
    await client.query('DELETE FROM scan_failure_queue_entries WHERE scan_job_id IN ($1,$2)', [aJob, bJob]);
  }
}
