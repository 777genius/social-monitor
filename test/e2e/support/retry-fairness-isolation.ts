import { randomUUID } from 'node:crypto';
import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import type { ScanFailureQueuePort, ScanRetryQueuePort } from '@social-monitor/ingestion/ports';
import type { Client } from 'pg';

type Source = { readonly binding: string; readonly policy: string };
type Fixture = { readonly tenant: string; readonly workspace: string; readonly interest: string;
  readonly a: Source; readonly b: Source };

/** Only called after the enclosing E2E verifies its private disposable database. */
export async function checkRetryFairnessIsolation(client: Client, queue: ScanFailureQueuePort & ScanRetryQueuePort,
  fixture: Fixture): Promise<void> {
  const aJob = randomUUID(), aSiblingJob = randomUUID(), bJob = randomUUID();
  const enqueue = (source: Source, scanJobId: string) => queue.enqueueRetry({
    tenantId: tenantId(fixture.tenant), workspaceId: workspaceId(fixture.workspace), scanJobId,
    interestId: fixture.interest, sourceBindingId: source.binding, scanPolicyId: source.policy,
    providerKey: 'fake-source', sourceQuery: { mode: 'search', query: 'synthetic' },
    correlationId: 'synthetic', causationId: 'synthetic', attemptNumber: 1, nextAttemptNumber: 2,
    retryBudget: 3, failureReason: 'synthetic failure',
  });
  const claim = () => queue.claimRetries({ limit: 1, now: new Date(), visibilityTimeoutSeconds: 300 });
  try {
    await enqueue(fixture.a, aJob);
    await enqueue(fixture.a, aSiblingJob);
    await client.query("UPDATE scan_failure_queue_entries SET created_at='1900-01-01' WHERE scan_job_id=$1", [aJob]);
    await client.query("UPDATE scan_failure_queue_entries SET created_at='1900-01-02' WHERE scan_job_id=$1", [aSiblingJob]);
    const first = await claim();
    expect(first.map((entry) => entry.command.scanJobId)).toEqual([aJob]);
    await first[0]!.nack({ requeue: true });
    await enqueue(fixture.b, bJob);
    await client.query("UPDATE scan_failure_queue_entries SET created_at='1900-01-03' WHERE scan_job_id=$1", [bJob]);
    const second = await claim();
    expect(second.map((entry) => entry.command.scanJobId)).toEqual([bJob]);
    await first[0]!.ack();
    await second[0]!.ack();
    const rows = await client.query('SELECT scan_job_id FROM scan_failure_queue_entries WHERE scan_job_id IN ($1,$2,$3)',
      [aJob, aSiblingJob, bJob]);
    expect(rows.rows.map((row: { scan_job_id: string }) => row.scan_job_id).sort()).toEqual([aJob, aSiblingJob].sort());

    // Ack removes the first row, but must not erase the lane's turn while
    // it still has a backlog and another binding is waiting.
    await client.query('DELETE FROM scan_failure_queue_entries WHERE scan_job_id IN ($1,$2,$3)', [aJob, aSiblingJob, bJob]);
    await enqueue(fixture.a, aJob);
    await enqueue(fixture.a, aSiblingJob);
    await client.query("UPDATE scan_failure_queue_entries SET created_at='1900-01-01' WHERE scan_job_id=$1", [aJob]);
    await client.query("UPDATE scan_failure_queue_entries SET created_at='1900-01-02' WHERE scan_job_id=$1", [aSiblingJob]);
    const acknowledged = await claim();
    expect(acknowledged.map((entry) => entry.command.scanJobId)).toEqual([aJob]);
    await acknowledged[0]!.ack();
    await enqueue(fixture.b, bJob);
    await client.query("UPDATE scan_failure_queue_entries SET created_at='1900-01-03' WHERE scan_job_id=$1", [bJob]);
    const next = await claim();
    expect(next.map((entry) => entry.command.scanJobId)).toEqual([bJob]);
  } finally {
    await client.query('DELETE FROM scan_failure_queue_entries WHERE scan_job_id IN ($1,$2,$3)', [aJob, aSiblingJob, bJob]);
  }
}
