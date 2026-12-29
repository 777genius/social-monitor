import { randomUUID } from 'node:crypto';
import { runWithTenantDatabaseAccess } from '@social-monitor/platform-persistence';
import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import { SourceItem } from '@social-monitor/ingestion/domain';
import type { FeedProjectionPort, ProjectFeedItemsCommand, ProjectSourceEngagementCommand,
  ScanLease, ScanLeasePort, SourceEngagementProjectionPort } from '@social-monitor/ingestion/ports';
import type { PrismaIngestionClient } from '@social-monitor/ingestion/adapters/persistence/prisma/prisma-ingestion-client';
import { PrismaSourceItemRepository } from '@social-monitor/ingestion/adapters/persistence/prisma/prisma-source-item.repository';
import type { Client } from 'pg';

type Fixture = { readonly tenant: string; readonly workspace: string; readonly interest: string;
  readonly a: string; readonly b: string };

/** Called only after the caller verifies the private disposable database identity. */
export async function checkEngagementAdmissionIsolation(client: Client, prisma: PrismaIngestionClient,
  leases: ScanLeasePort, feed: FeedProjectionPort, engagement: SourceEngagementProjectionPort, fixture: Fixture): Promise<void> {
  const scope = { tenantId: tenantId(fixture.tenant), workspaceId: workspaceId(fixture.workspace) };
  const acquire = (binding: string) => runWithTenantDatabaseAccess(scope, () => leases.acquire({ ...scope,
    sourceBindingId: binding, providerKey: 'fake-source', scanJobId: randomUUID(), workerId: 'synthetic',
    leasedAt: new Date(), ttlSeconds: 300 }));
  const a = await acquire(fixture.a), b = await acquire(fixture.b);
  if (a === null || b === null || a.sourceAdmissionId === undefined || b.sourceAdmissionId === undefined) {
    throw new Error('Synthetic source admissions unavailable');
  }
  const aId = randomUUID(), bId = randomUUID(), foreignFeed = randomUUID(), now = new Date();
  const source = (binding: string, id: string) => SourceItem.ingest({ ...scope, sourceBindingId: binding, id,
    externalId: `synthetic-engagement-${id}`, canonicalUrl: `https://example.test/${id}`, title: 'Synthetic', body: 'Synthetic',
    publishedAt: now, ingestedAt: now });
  const repo = new PrismaSourceItemRepository(prisma);
  const feedCommand = (binding: string, lease: ScanLease, item: SourceItem): ProjectFeedItemsCommand => ({
    ...scope, interestId: fixture.interest, sourceBindingId: binding, providerKey: 'fake-source', sourceItems: [item],
    scan: { scanJobId: lease.scanJobId, admissionId: lease.sourceAdmissionId }, snapshots: {
      interestQuerySnapshot: { interestId: fixture.interest, query: 'synthetic' },
      sourceBindingSnapshot: { sourceBindingId: binding, providerKey: 'fake-source',
        sourceQuery: { mode: 'search', query: 'synthetic' } }, workspaceScopeSnapshot: scope } });
  const metricCommand = (binding: string, lease: ScanLease, id: string, likes: number,
    observedAt = now): ProjectSourceEngagementCommand => ({
    ...scope, sourceBindingId: binding, scanJobId: lease.scanJobId, providerKey: 'fake-source', observedAt,
    scan: { scanJobId: lease.scanJobId, admissionId: lease.sourceAdmissionId }, samples: [{
      externalId: `synthetic-engagement-${id}`, sourceItemId: id, publishedAt: now, metrics: { likes },
      metricsFingerprint: `synthetic-${likes}`, providerMetadataPatch: { likes }, refreshReadModels: true }] });
  let locked = false, pendingA: Promise<string> | undefined, pendingB: Promise<string> | undefined;
  let timeout: NodeJS.Timeout | undefined;
  try {
    const seed = async (binding: string, lease: ScanLease, id: string) => {
      const item = source(binding, id);
      const saved = await runWithTenantDatabaseAccess(scope, () => repo.saveBatch({ ...scope, providerKey: 'fake-source', items: [item],
        scan: { sourceBindingId: binding, scanJobId: lease.scanJobId, admissionId: lease.sourceAdmissionId } }));
      await runWithTenantDatabaseAccess(scope, () => feed.project(feedCommand(binding, lease, saved.items[0]!.persistedItem)));
    };
    await seed(fixture.a, a, aId);
    await seed(fixture.b, b, bId);
    // A shared source identity may already be linked to another binding's feed.
    await client.query('INSERT INTO feed_items (id,tenant_id,workspace_id,interest_id,source_item_id,source_binding_id,provider_key,'
      + 'dedupe_key,canonical_url,title,body_preview,author_handle,published_at,observed_at,provider_metadata,status,created_at,updated_at) '
      + 'SELECT $1,tenant_id,workspace_id,interest_id,source_item_id,$2,provider_key,$3,canonical_url,title,body_preview,author_handle,'
      + 'published_at,observed_at,provider_metadata,status,created_at,updated_at FROM feed_items WHERE source_item_id=$4',
    [foreignFeed, fixture.b, `synthetic-foreign-${foreignFeed}`, aId]);
    const foreignBefore = (await client.query('SELECT provider_metadata FROM feed_items WHERE id=$1', [foreignFeed])).rows;
    await runWithTenantDatabaseAccess(scope, () => engagement.project(metricCommand(fixture.a, a, aId, 10)));
    expect((await client.query('SELECT provider_metadata FROM feed_items WHERE id=$1', [foreignFeed])).rows).toEqual(foreignBefore);
    expect((await client.query('SELECT id FROM feed_signal_baseline_samples WHERE feed_item_id=$1', [foreignFeed])).rows).toEqual([]);
    await runWithTenantDatabaseAccess(scope, () => engagement.project(metricCommand(fixture.b, b, bId, 10)));
    const bBeforeCrossSource = await metricState(client, bId);
    const foreignSample = { ...metricCommand(fixture.a, a, aId, 99).samples[0]!,
      externalId: `synthetic-engagement-${bId}`, sourceItemId: undefined };
    await expect(runWithTenantDatabaseAccess(scope, () => engagement.project({
      ...metricCommand(fixture.a, a, aId, 99), samples: [foreignSample] })))
      .rejects.toThrow('Engagement sample source item was not persisted');
    expect(await metricState(client, bId)).toEqual(bBeforeCrossSource);
    // Age both sources beyond retention windows: A must clean itself without
    // deleting B, even though both are inside the same workspace.
    await client.query("UPDATE source_item_engagement_observations SET observed_at=now()-interval '40 days' WHERE source_item_id IN ($1,$2)", [aId, bId]);
    await client.query("UPDATE source_item_engagement_daily_rollups SET day=(now()-interval '400 days')::date WHERE source_item_id IN ($1,$2)", [aId, bId]);
    const bBeforeRetention = await metricState(client, bId);
    expect(await runWithTenantDatabaseAccess(scope, () => engagement.project({
      ...metricCommand(fixture.a, a, aId, 10, new Date(now.getTime() + 2 * 86_400_000)), samples: [] })))
      .toMatchObject({ retentionObservationsPurged: 1, retentionRollupsPurged: 1 });
    expect(await metricState(client, bId)).toEqual(bBeforeRetention);
    const before = await client.query('SELECT provider_metadata FROM feed_items WHERE source_item_id=$1', [aId]);
    const beforeMetrics = await metricState(client, aId);
    expect(beforeMetrics.snapshot).toHaveLength(1);
    expect(beforeMetrics.observations).toHaveLength(0);
    expect(beforeMetrics.rollups).toHaveLength(0);
    const later = new Date(now.getTime() + 2 * 86_400_000);
    await client.query('BEGIN');
    locked = true;
    await client.query('DELETE FROM source_scan_admissions WHERE id=$1', [a.sourceAdmissionId]);
    pendingA = runWithTenantDatabaseAccess(scope, () => engagement.project(metricCommand(fixture.a, a, aId, 11, later)))
      .then(() => 'saved', () => 'rejected');
    await waitForLock(client);
    pendingB = runWithTenantDatabaseAccess(scope, () => engagement.project(metricCommand(fixture.b, b, bId, 12, later)))
      .then(() => 'saved', () => 'rejected');
    const deadline = new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('Independent engagement projection stalled')), 4_000); });
    expect(await Promise.race([pendingB, deadline])).toBe('saved');
    await client.query('COMMIT');
    locked = false;
    expect(await pendingA).toBe('rejected');
    expect((await client.query('SELECT provider_metadata FROM feed_items WHERE source_item_id=$1', [aId])).rows).toEqual(before.rows);
    expect(await metricState(client, aId)).toEqual(beforeMetrics);
    const bMetrics = await metricState(client, bId);
    expect(bMetrics.snapshot).toEqual([expect.objectContaining({ likes: '12' })]);
    // B's own later scan may clean B's aged records.
    expect(bMetrics.observations).toHaveLength(1);
    expect(bMetrics.rollups).toHaveLength(1);
    expect((await client.query('SELECT provider_metadata FROM feed_items WHERE source_item_id=$1', [bId])).rows)
      .toEqual([expect.objectContaining({ provider_metadata: expect.objectContaining({ likes: 12 }) })]);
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

async function metricState(client: Client, id: string) {
  const snapshot = await client.query('SELECT * FROM source_item_engagement_snapshots WHERE source_item_id=$1', [id]);
  const observations = await client.query('SELECT * FROM source_item_engagement_observations WHERE source_item_id=$1 ORDER BY observed_at', [id]);
  const rollups = await client.query('SELECT * FROM source_item_engagement_daily_rollups WHERE source_item_id=$1 ORDER BY day', [id]);
  return { snapshot: snapshot.rows, observations: observations.rows, rollups: rollups.rows };
}

async function waitForLock(client: Client): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    await client.query('SELECT pg_stat_clear_snapshot()');
    const result = await client.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid<>pg_backend_pid() AND state='active' AND wait_event_type='Lock' AND query LIKE '%source_scan_admissions%') AS waiting");
    if (result.rows[0]?.waiting === true) return;
    await client.query('SELECT pg_sleep(0.02)');
  }
  throw new Error('Synthetic engagement write did not reach its admission lock');
}
