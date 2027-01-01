import { randomUUID } from 'node:crypto';
import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import type { ScanFailureQueuePort, ScanRetryDelivery, ScanRetryQueuePort } from '@social-monitor/ingestion/ports';
import type { Client } from 'pg';

type Fixture = { readonly tenant: string; readonly workspace: string; readonly interest: string;
  readonly a: { readonly binding: string; readonly policy: string };
  readonly b: { readonly binding: string; readonly policy: string } };

/** Called only after the caller verifies the private disposable database identity. */
export async function checkRetryClaimIsolation(client: Client, queue: ScanFailureQueuePort & ScanRetryQueuePort,
  fixture: Fixture): Promise<void> {
  const aJob = randomUUID(), bJob = randomUUID(), now = new Date();
  for (const [source, job] of [[fixture.a, aJob], [fixture.b, bJob]] as const) {
    await queue.enqueueRetry({ tenantId: tenantId(fixture.tenant), workspaceId: workspaceId(fixture.workspace),
      scanJobId: job, interestId: fixture.interest, sourceBindingId: source.binding, scanPolicyId: source.policy,
      providerKey: 'fake-source', sourceQuery: { mode: 'search', query: 'synthetic' },
      correlationId: 'synthetic', causationId: 'synthetic', attemptNumber: 1, nextAttemptNumber: 2,
      retryBudget: 3, failureReason: 'synthetic failure' });
  }
  await client.query("UPDATE scan_failure_queue_entries SET created_at='2001-01-01' WHERE scan_job_id=$1", [aJob]);
  await client.query("UPDATE scan_failure_queue_entries SET created_at='2001-01-02' WHERE scan_job_id=$1", [bJob]);
  let claiming: Promise<readonly ScanRetryDelivery[]> | undefined, timeout: NodeJS.Timeout | undefined;
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM scan_failure_queue_entries WHERE scan_job_id=$1 FOR UPDATE', [aJob]);
    claiming = queue.claimRetries({ limit: 1, now, visibilityTimeoutSeconds: 300 });
    const deadline = new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('Healthy retry claim stalled')), 4_000); });
    const result = await Promise.race([claiming, deadline]);
    expect(result.map((entry) => entry.command.scanJobId)).toEqual([bJob]);
    expect(await result[0]!.renew(new Date(now.getTime() + 1_000))).toBe(true);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
    await client.query('ROLLBACK');
    if (claiming !== undefined) await Promise.all((await claiming).map((entry) => entry.nack({ requeue: true })));
  }
  try {
    const [left, right] = await Promise.all([
      queue.claimRetries({ limit: 100, now, visibilityTimeoutSeconds: 300 }),
      queue.claimRetries({ limit: 100, now, visibilityTimeoutSeconds: 300 }),
    ]);
    const claimed = [...left, ...right];
    expect(claimed.filter((entry) => entry.command.scanJobId === aJob)).toHaveLength(1);
    expect(claimed.filter((entry) => entry.command.scanJobId === bJob)).toHaveLength(1);
    const tokens = await client.query('SELECT claim_token FROM scan_failure_queue_entries WHERE scan_job_id IN ($1,$2)', [aJob, bJob]);
    expect(new Set(tokens.rows.map((entry) => entry.claim_token)).size).toBe(2);
    await Promise.all(claimed.map((entry) => entry.nack({ requeue: true })));
    await client.query("UPDATE scan_failure_queue_entries SET source_query='{}'::jsonb WHERE scan_job_id=$1", [aJob]);
    const afterMalformed = await queue.claimRetries({ limit: 100, now, visibilityTimeoutSeconds: 300 });
    expect(afterMalformed.map((entry) => entry.command.scanJobId)).toContain(bJob);
    expect(afterMalformed.map((entry) => entry.command.scanJobId)).not.toContain(aJob);
    await Promise.all(afterMalformed.map((entry) => entry.nack({ requeue: true })));
    const malformed = await client.query('SELECT claim_token IS NOT NULL AS held FROM scan_failure_queue_entries WHERE scan_job_id=$1', [aJob]);
    expect(malformed.rows).toEqual([{ held: true }]);
  } finally {
    await client.query('DELETE FROM scan_failure_queue_entries WHERE scan_job_id IN ($1,$2)', [aJob, bJob]);
  }
}
