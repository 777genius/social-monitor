import { randomUUID } from 'node:crypto';
import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import type { ScanFailureQueuePort, ScanRetryDelivery, ScanRetryQueuePort } from '@social-monitor/ingestion/ports';
import type { Client } from 'pg';

type Fixture = { readonly tenant: string; readonly workspace: string; readonly interest: string;
  readonly binding: string; readonly policy: string };

/** Called only after the caller verifies the private disposable database identity. */
export async function checkExpiredRetryLock(client: Client, queue: ScanFailureQueuePort & ScanRetryQueuePort,
  fixture: Fixture): Promise<void> {
  for (const operation of ['renew', 'ack', 'nack'] as const) {
    const job = randomUUID();
    await queue.enqueueRetry({ tenantId: tenantId(fixture.tenant), workspaceId: workspaceId(fixture.workspace),
      scanJobId: job, interestId: fixture.interest, sourceBindingId: fixture.binding, scanPolicyId: fixture.policy,
      providerKey: 'fake-source', sourceQuery: { mode: 'search', query: 'synthetic' },
      correlationId: 'synthetic', causationId: 'synthetic', attemptNumber: 1, nextAttemptNumber: 2,
      retryBudget: 3, failureReason: 'synthetic failure' });
    const claims = await queue.claimRetries({ limit: 100, now: new Date(), visibilityTimeoutSeconds: 300 });
    const delivery = claims.find((entry) => entry.command.scanJobId === job);
    if (delivery === undefined) throw new Error('Synthetic retry claim was not acquired');
    await Promise.all(claims.filter((entry) => entry !== delivery).map((entry) => entry.nack({ requeue: true })));
    let pending: Promise<unknown> | undefined;
    try {
      await client.query("UPDATE scan_failure_queue_entries SET claimed_until=clock_timestamp()+interval '1 second' WHERE scan_job_id=$1", [job]);
      await client.query('BEGIN');
      try {
        await client.query('SELECT id FROM scan_failure_queue_entries WHERE scan_job_id=$1 FOR UPDATE', [job]);
        pending = invoke(delivery, operation);
        await waitForLock(client);
        await client.query('SELECT pg_sleep(1.1)');
      } finally { await client.query('COMMIT'); }
      const result = await pending;
      if (operation === 'renew') expect(result).toBe(false);
      const row = await client.query("SELECT status,claim_token IS NOT NULL AS held,claimed_until <= clock_timestamp() AS expired FROM scan_failure_queue_entries WHERE scan_job_id=$1", [job]);
      expect(row.rows).toEqual([{ status: 'RETRY_ENQUEUED', held: true, expired: true }]);
      const recovered = await queue.claimRetries({ limit: 100, now: new Date(), visibilityTimeoutSeconds: 300 });
      expect(recovered.find((entry) => entry.command.scanJobId === job)).toBeDefined();
      await Promise.all(recovered.map((entry) => entry.nack({ requeue: true })));
    } finally {
      if (pending !== undefined) await pending.catch(() => undefined);
      await client.query('DELETE FROM scan_failure_queue_entries WHERE scan_job_id=$1', [job]);
    }
  }
}

function invoke(delivery: ScanRetryDelivery, operation: 'renew' | 'ack' | 'nack'): Promise<unknown> {
  if (operation === 'renew') return delivery.renew(new Date());
  if (operation === 'ack') return delivery.ack();
  return delivery.nack({ requeue: false });
}

async function waitForLock(client: Client): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    await client.query('SELECT pg_stat_clear_snapshot()');
    const result = await client.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid<>pg_backend_pid() AND state='active' AND wait_event_type='Lock' AND query LIKE '%scan_failure_queue_entries%') AS waiting");
    if (result.rows[0]?.waiting === true) return;
    await client.query('SELECT pg_sleep(0.02)');
  }
  throw new Error('Synthetic retry operation did not reach its row lock');
}
