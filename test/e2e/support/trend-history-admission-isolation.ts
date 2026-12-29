import { randomUUID } from 'node:crypto';
import { runWithTenantDatabaseAccess } from '@social-monitor/platform-persistence';
import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import { PrismaGitHubRepositoryTrendHistoryRepository } from '@social-monitor/ingestion/adapters/persistence/prisma/prisma-github-repository-trend-history.repository';
import type { PrismaIngestionClient } from '@social-monitor/ingestion/adapters/persistence/prisma/prisma-ingestion-client';
import type { Client } from 'pg';

/** Only invoked against the caller's verified disposable PostgreSQL cluster. */
export async function checkTrendHistoryAdmissionIsolation(client: Client, prisma: PrismaIngestionClient,
  fixture: { tenant: string; workspace: string; interest: string; a: string; b: string }): Promise<void> {
  const scope = { tenantId: tenantId(fixture.tenant), workspaceId: workspaceId(fixture.workspace) };
  const jobA = randomUUID(), jobB = randomUUID(), admissionA = randomUUID(), admissionB = randomUUID();
  const itemA = randomUUID(), itemB = randomUUID();
  const checkedAt = new Date('2026-12-19T12:00:00Z'), repoName = `synthetic/${randomUUID()}`;
  const repo = new PrismaGitHubRepositoryTrendHistoryRepository(prisma, { generate: randomUUID });
  const scan = (binding: string, job: string, admission: string) => ({ ...scope, sourceBindingId: binding,
    providerKey: 'github-repo-radar', scanJobId: job, admissionId: admission });
  const record = (binding: string, job: string, stars: number) => ({ ...scope, interestId: fixture.interest,
    sourceBindingId: binding, scanJobId: job, sourceItemId: binding === fixture.a ? itemA : itemB, repositoryFullName: repoName,
    repositoryUrl: 'https://example.test/synthetic', topics: [], totalStars: stars, stars24h: 1, stars48h: 1,
    stars7d: 1, stars30d: 1, stars90d: 1, rank: 1, primaryWindow: '24h', checkedAt,
    observedAt: checkedAt, source: 'synthetic', metadata: {} });
  const run = (binding: string, job: string, admission: string, stars: number) =>
    runWithTenantDatabaseAccess(scope, () => repo.saveBatch({ records: [record(binding, job, stars)],
      scan: scan(binding, job, admission) }));
  await client.query('INSERT INTO source_scan_admissions(id,tenant_id,workspace_id,source_binding_id,provider_key,scan_job_id,acquired_at) '
    + "VALUES($1,$2,$3,$4,'github-repo-radar',$5,now()),($6,$2,$3,$7,'github-repo-radar',$8,now())",
  [admissionA, scope.tenantId, scope.workspaceId, fixture.a, jobA, admissionB, fixture.b, jobB]);
  await client.query('INSERT INTO source_items(id,tenant_id,workspace_id,source_binding_id,provider_key,provider_item_id,canonical_url,title,body,published_at,content_hash,observed_at,metadata) '
    + "VALUES($1,$2,$3,$4,'github-repo-radar',$1::uuid::text,'https://example.test/a','a','a',now(),'a',now(),'{}'),"
    + "($5,$2,$3,$6,'github-repo-radar',$5::uuid::text,'https://example.test/b','b','b',now(),'b',now(),'{}')",
  [itemA, scope.tenantId, scope.workspaceId, fixture.a, itemB, fixture.b]);
  let locked = false, pending: Promise<string> | undefined;
  try {
    await run(fixture.b, jobB, admissionB, 10);
    await expect(runWithTenantDatabaseAccess(scope, () => repo.saveBatch({
      records: [{ ...record(fixture.a, jobA, 10), sourceItemId: itemB }], scan: scan(fixture.a, jobA, admissionA),
    }))).rejects.toThrow('Trend history source item unavailable');
    await expect(run(fixture.a, jobA, admissionA, 99)).rejects.toThrow('Shared trend snapshot conflicts');
    expect((await client.query('SELECT id FROM github_repository_trend_candidates WHERE scan_job_id=$1', [jobA])).rows).toEqual([]);
    await run(fixture.a, jobA, admissionA, 10);
    const snapshot = await client.query('SELECT total_stars FROM github_repository_trend_snapshots WHERE tenant_id=$1 AND repository_full_name=$2',
      [scope.tenantId, repoName]);
    expect(snapshot.rows).toEqual([{ total_stars: 10 }]);
    await client.query('BEGIN'); locked = true;
    await client.query('DELETE FROM source_scan_admissions WHERE id=$1', [admissionA]);
    pending = run(fixture.a, jobA, admissionA, 100).then(() => 'saved', () => 'rejected');
    let waiting = false;
    for (let n = 0; n < 100; n += 1) {
      await client.query('SELECT pg_stat_clear_snapshot()');
      const state = await client.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid<>pg_backend_pid() AND state='active' AND wait_event_type='Lock' AND query LIKE '%source_scan_admissions%') AS waiting");
      if (state.rows[0]?.waiting === true) { waiting = true; break; }
      await client.query('SELECT pg_sleep(0.02)');
    }
    expect(waiting).toBe(true);
    await expect(run(fixture.b, jobB, admissionB, 10)).resolves.toEqual({ saved: 1 });
    await client.query('COMMIT'); locked = false;
    expect(await pending).toBe('rejected');
    await expect(run(fixture.a, jobA, admissionA, 10)).rejects.toThrow('Trend history source admission unavailable');
    expect((await client.query('SELECT total_stars FROM github_repository_trend_snapshots WHERE tenant_id=$1 AND repository_full_name=$2',
      [scope.tenantId, repoName])).rows).toEqual([{ total_stars: 10 }]);
  } finally {
    if (locked) await client.query('ROLLBACK');
    if (pending !== undefined) await pending;
    await client.query('DELETE FROM source_scan_admissions WHERE id IN ($1,$2)', [admissionA, admissionB]);
    for (const table of ['github_repository_trend_candidates', 'github_repository_trend_results', 'github_repository_trend_snapshots']) {
      await client.query(`DELETE FROM ${table} WHERE tenant_id=$1 AND repository_full_name=$2`, [scope.tenantId, repoName]);
    }
    await client.query('DELETE FROM source_items WHERE id IN ($1,$2)', [itemA, itemB]);
  }
}
