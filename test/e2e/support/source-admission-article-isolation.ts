import { randomUUID } from 'node:crypto';
import { runWithTenantDatabaseAccess } from '@social-monitor/platform-persistence';
import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import { SourceItem } from '@social-monitor/ingestion/domain';
import type { ArticleCaptureAttempt } from '@social-monitor/ingestion/domain/value-objects/article-capture-attempt';
import type { ScanLeasePort } from '@social-monitor/ingestion/ports';
import type { PrismaIngestionClient } from '@social-monitor/ingestion/adapters/persistence/prisma/prisma-ingestion-client';
import { PrismaSourceItemRepository } from '@social-monitor/ingestion/adapters/persistence/prisma/prisma-source-item.repository';
import type { Client } from 'pg';

type Fixture = { readonly tenant: string; readonly workspace: string; readonly a: string; readonly b: string };

/** Called only after the caller verifies the private disposable database identity. */
export async function checkSourceAdmissionArticle(client: Client, prisma: PrismaIngestionClient,
  leases: ScanLeasePort, fixture: Fixture): Promise<void> {
  const scope = { tenantId: tenantId(fixture.tenant), workspaceId: workspaceId(fixture.workspace) };
  const acquire = (binding: string) => runWithTenantDatabaseAccess(scope, () => leases.acquire({ ...scope,
    sourceBindingId: binding, providerKey: 'fake-source', scanJobId: randomUUID(), workerId: 'synthetic',
    leasedAt: new Date(), ttlSeconds: 300 }));
  const a = await acquire(fixture.a), b = await acquire(fixture.b);
  if (a === null || b === null || a.sourceAdmissionId === undefined || b.sourceAdmissionId === undefined) {
    throw new Error('Synthetic source admissions unavailable');
  }
  const id = randomUUID(), externalId = `synthetic-article-${randomUUID()}`, bId = randomUUID();
  const now = new Date(), aScope = { ...scope, sourceBindingId: fixture.a, providerKey: 'fake-source' };
  const repo = new PrismaSourceItemRepository(prisma);
  let locked = false, aWrite: Promise<string> | undefined, bWrite: Promise<string> | undefined;
  let timeout: NodeJS.Timeout | undefined;
  const item = (sourceBindingId: string, itemId: string, external: string) => SourceItem.ingest({ ...scope,
    sourceBindingId, id: itemId, externalId: external, canonicalUrl: 'https://example.test/article',
    title: 'Synthetic', body: 'Synthetic native', publishedAt: new Date('2000-01-01T00:00:00Z'), ingestedAt: now });
  const expected: ArticleCaptureAttempt = { version: 'article_capture_attempt.v1', nativeRevision: 'synthetic',
    articleUrl: 'https://example.test/article', representationVersion: 'synthetic', status: 'running', attemptCount: 1,
    nextAttemptAt: null, reasonCode: 'synthetic', reservationToken: 'synthetic', scanJobId: a.scanJobId,
    scanFence: a.fencingToken, leaseUntil: a.expiresAt.toISOString() };
  try {
    await client.query('INSERT INTO source_items(id,tenant_id,workspace_id,source_binding_id,provider_key,provider_item_id,'
      + 'canonical_url,title,body,published_at,content_hash,observed_at,metadata) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)',
    [id, fixture.tenant, fixture.workspace, fixture.a, 'fake-source', externalId, 'https://example.test/article',
      'Synthetic', 'Synthetic native', new Date('2000-01-01T00:00:00Z'), 'synthetic-hash', now, { articleContent: { status: 'failed' } }]);
    await client.query('BEGIN');
    locked = true;
    await client.query('DELETE FROM source_scan_admissions WHERE id=$1', [a.sourceAdmissionId]);
    const scan = { scanJobId: a.scanJobId, admissionId: a.sourceAdmissionId };
    aWrite = runWithTenantDatabaseAccess(scope, () => repo.saveBatch({ ...aScope, items: [item(fixture.a, id, externalId)],
      scan: { ...scan, sourceBindingId: fixture.a } })).then(() => 'saved', () => 'rejected');
    await waitForLock(client);
    bWrite = runWithTenantDatabaseAccess(scope, () => repo.saveBatch({ ...scope, providerKey: 'fake-source',
      items: [item(fixture.b, bId, `synthetic-independent-${bId}`)],
      scan: { sourceBindingId: fixture.b, scanJobId: b.scanJobId, admissionId: b.sourceAdmissionId } }))
      .then(() => 'saved', () => 'rejected');
    const deadline = new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('Independent source write stalled')), 4_000); });
    expect(await Promise.race([bWrite, deadline])).toBe('saved');
    await client.query('COMMIT');
    locked = false;
    expect(await aWrite).toBe('rejected');
    await expect(runWithTenantDatabaseAccess(scope, () => repo.findDueArticleCaptures({ ...aScope, now, limit: 20,
      liveArticleCredentialIdentities: [], scan }))).rejects.toThrow('Scan source admission unavailable');
    expect(await runWithTenantDatabaseAccess(scope, () => repo.reserveArticleCapture({ ...aScope, externalId,
      expectedNativeRevision: 'synthetic', expectedArticleUrl: 'https://example.test/article', reservationToken: 'synthetic',
      lease: a, now }))).toBeNull();
    expect(await runWithTenantDatabaseAccess(scope, () => repo.completeArticleCapture({ ...aScope,
      item: item(fixture.a, id, externalId), expected, lease: a, now }))).toBeNull();
    const rows = await client.query('SELECT body,metadata FROM source_items WHERE id=$1', [id]);
    expect(rows.rows).toEqual([{ body: 'Synthetic native', metadata: { articleContent: { status: 'failed' } } }]);
    expect((await client.query('SELECT id FROM source_items WHERE id=$1', [bId])).rows).toEqual([{ id: bId }]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
    if (locked) await client.query('ROLLBACK');
    if (aWrite !== undefined) await aWrite;
    if (bWrite !== undefined) await bWrite;
    await client.query('DELETE FROM source_scan_admissions WHERE id=$1', [a.sourceAdmissionId]);
    await client.query('DELETE FROM source_items WHERE id IN ($1,$2)', [id, bId]);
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
  throw new Error('Synthetic source write did not reach its admission lock');
}
