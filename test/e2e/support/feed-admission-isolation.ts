import { randomUUID } from 'node:crypto';
import { runWithTenantDatabaseAccess } from '@social-monitor/platform-persistence';
import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import { SourceItem } from '@social-monitor/ingestion/domain';
import type { FeedProjectionPort, ProjectFeedItemsCommand, ScanLease, ScanLeasePort } from '@social-monitor/ingestion/ports';
import type { PrismaIngestionClient } from '@social-monitor/ingestion/adapters/persistence/prisma/prisma-ingestion-client';
import { PrismaSourceItemRepository } from '@social-monitor/ingestion/adapters/persistence/prisma/prisma-source-item.repository';
import type { Client } from 'pg';

type Fixture = { readonly tenant: string; readonly workspace: string; readonly interest: string;
  readonly a: string; readonly b: string };

/** Called only after the caller verifies the private disposable database identity. */
export async function checkFeedAdmissionIsolation(client: Client, prisma: PrismaIngestionClient,
  leases: ScanLeasePort, projection: FeedProjectionPort, fixture: Fixture): Promise<void> {
  const scope = { tenantId: tenantId(fixture.tenant), workspaceId: workspaceId(fixture.workspace) };
  const acquire = (binding: string) => runWithTenantDatabaseAccess(scope, () => leases.acquire({ ...scope,
    sourceBindingId: binding, providerKey: 'fake-source', scanJobId: randomUUID(), workerId: 'synthetic',
    leasedAt: new Date(), ttlSeconds: 300 }));
  const a = await acquire(fixture.a), b = await acquire(fixture.b);
  if (a === null || b === null || a.sourceAdmissionId === undefined || b.sourceAdmissionId === undefined) {
    throw new Error('Synthetic source admissions unavailable');
  }
  const aId = randomUUID(), bId = randomUUID(), now = new Date();
  const source = (binding: string, id: string) => SourceItem.ingest({ ...scope, sourceBindingId: binding, id,
    externalId: `synthetic-feed-${id}`, canonicalUrl: `https://example.test/${id}`, title: 'Synthetic', body: 'Synthetic',
    publishedAt: now, ingestedAt: now });
  const repo = new PrismaSourceItemRepository(prisma);
  const command = (binding: string, lease: ScanLease, item: SourceItem): ProjectFeedItemsCommand => ({
    ...scope, interestId: fixture.interest, sourceBindingId: binding, providerKey: 'fake-source', sourceItems: [item],
    scan: { scanJobId: lease.scanJobId, admissionId: lease.sourceAdmissionId }, snapshots: {
      interestQuerySnapshot: { interestId: fixture.interest, query: 'synthetic' },
      sourceBindingSnapshot: { sourceBindingId: binding, providerKey: 'fake-source',
        sourceQuery: { mode: 'search', query: 'synthetic' } }, workspaceScopeSnapshot: scope } });
  let locked = false, pendingA: Promise<string> | undefined, pendingB: Promise<string> | undefined;
  let timeout: NodeJS.Timeout | undefined;
  try {
    const write = (binding: string, lease: ScanLease, item: SourceItem) => runWithTenantDatabaseAccess(scope, () =>
      repo.saveBatch({ ...scope, providerKey: 'fake-source', items: [item],
        scan: { sourceBindingId: binding, scanJobId: lease.scanJobId, admissionId: lease.sourceAdmissionId } }));
    const aItem = (await write(fixture.a, a, source(fixture.a, aId))).items[0]!.persistedItem;
    const bItem = (await write(fixture.b, b, source(fixture.b, bId))).items[0]!.persistedItem;
    await expect(runWithTenantDatabaseAccess(scope, () => projection.project(
      command(fixture.a, { ...a, scanJobId: b.scanJobId }, aItem)))).rejects.toThrow();
    await expect(runWithTenantDatabaseAccess(scope, () => projection.project(
      command(fixture.a, { ...a, sourceAdmissionId: b.sourceAdmissionId }, aItem)))).rejects.toThrow();
    await client.query('BEGIN');
    locked = true;
    await client.query('DELETE FROM source_scan_admissions WHERE id=$1', [a.sourceAdmissionId]);
    pendingA = runWithTenantDatabaseAccess(scope, () => projection.project(command(fixture.a, a, aItem)))
      .then(() => 'saved', () => 'rejected');
    await waitForLock(client);
    pendingB = runWithTenantDatabaseAccess(scope, () => projection.project(command(fixture.b, b, bItem)))
      .then(() => 'saved', () => 'rejected');
    const deadline = new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('Independent feed projection stalled')), 4_000); });
    expect(await Promise.race([pendingB, deadline])).toBe('saved');
    await client.query('COMMIT');
    locked = false;
    expect(await pendingA).toBe('rejected');
    const rows = await client.query('SELECT source_item_id FROM feed_items WHERE source_item_id IN ($1,$2)', [aId, bId]);
    expect(rows.rows).toEqual([{ source_item_id: bId }]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
    if (locked) await client.query('ROLLBACK');
    if (pendingA !== undefined) await pendingA;
    if (pendingB !== undefined) await pendingB;
    await client.query('DELETE FROM source_scan_admissions WHERE id=$1', [a.sourceAdmissionId]);
    await client.query('DELETE FROM feed_signal_baseline_samples WHERE feed_item_id IN (SELECT id FROM feed_items WHERE source_item_id IN ($1,$2))', [aId, bId]);
    await client.query('DELETE FROM feed_items WHERE source_item_id IN ($1,$2)', [aId, bId]);
    await client.query('DELETE FROM source_items WHERE id IN ($1,$2)', [aId, bId]);
    await client.query('DELETE FROM scan_leases WHERE scan_job_id=$1', [a.scanJobId]);
    await runWithTenantDatabaseAccess(scope, () => leases.release(b));
  }
}

async function waitForLock(client: Client): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    await client.query('SELECT pg_stat_clear_snapshot()');
    const result = await client.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid<>pg_backend_pid() AND state='active' AND wait_event_type='Lock' AND query LIKE '%source_scan_admissions%') AS waiting");
    if (result.rows[0]?.waiting === true) return;
    await client.query('SELECT pg_sleep(0.02)');
  }
  throw new Error('Synthetic feed write did not reach its admission lock');
}
