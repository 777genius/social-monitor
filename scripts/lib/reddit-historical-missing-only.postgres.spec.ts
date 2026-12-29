import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import { SourceItem } from '@social-monitor/ingestion/domain';
import { PrismaSourceItemRepository } from '@social-monitor/ingestion/adapters/persistence/prisma/prisma-source-item.repository';
import { capturePostgresFixture } from '@social-monitor/ingestion/adapters/persistence/prisma/article-capture-postgres.spec-support';
import { PrismaFeedProjectionAdapter } from '@social-monitor/feed/adapters/persistence/prisma/prisma-feed-projection.adapter';
import { RedditSourceProvider } from '@social-monitor/ingestion/adapters/source/reddit/reddit-source.provider';
import { RedditHistoricalMissingOnlyFetcher, readExistingRedditIdentities } from './reddit-historical-missing-only';
import { xInsertOnlyFeedTransaction } from './x-historical-missing-only';
import { writeCollectionArtifactAtomically } from './reader-summary-clean-real-day-collection-artifact';
import { readerSummaryProductionHistoryScope } from './reader-summary-daily-maintenance-scope';
import { buildLiveRuntime } from './clean-real-day-provider-acquisition';
import type { CleanRealDayCollectionReport } from './clean-real-day-collection-report';

const url = process.env.INGESTION_CAPTURE_TEST_DATABASE_URL;
const sqlTest = url === undefined ? it.skip : it;
const scope = { tenantId: tenantId('00000000-0000-7000-8000-000000006101'), workspaceId: workspaceId('00000000-0000-7000-8000-000000006102'),
  interestId: '30000000-0000-4000-8000-000000000003', sourceBindingId: '40000000-0000-4000-8000-000000000004', providerKey: 'reddit' };
const observed = new Date('2026-12-19T12:00:00Z');

sqlTest('historical Reddit recovery does not purge other sources engagement history', async () => {
  const f = await capturePostgresFixture(url!, randomUUID().replaceAll('-', ''));
  try {
    await f.pool.query('CREATE TABLE engagement_observations (tenant_id uuid, workspace_id uuid, provider_key text, observed_at timestamptz)');
    await f.pool.query('CREATE TABLE engagement_rollups (tenant_id uuid, workspace_id uuid, provider_key text, day timestamptz)');
    await f.pool.query("INSERT INTO engagement_observations VALUES ($1,$2,'reddit','2026-10-01'),($1,$2,'rss','2026-10-01')", [scope.tenantId, scope.workspaceId]);
    await f.pool.query("INSERT INTO engagement_rollups VALUES ($1,$2,'reddit','2024-01-01'),($1,$2,'rss','2024-01-01')", [scope.tenantId, scope.workspaceId]);
    const transaction = async (operation: (tx: unknown) => Promise<unknown>) => operation({
      sourceItemEngagementObservation: { deleteMany: async ({ where }: { where: { tenantId: string; workspaceId: string; observedAt: { lt: Date } } }) =>
        ({ count: (await f.pool.query('DELETE FROM engagement_observations WHERE tenant_id=$1 AND workspace_id=$2 AND observed_at<$3', [where.tenantId, where.workspaceId, where.observedAt.lt])).rowCount }) },
      sourceItemEngagementDailyRollup: { deleteMany: async ({ where }: { where: { tenantId: string; workspaceId: string; day: { lt: Date } } }) =>
        ({ count: (await f.pool.query('DELETE FROM engagement_rollups WHERE tenant_id=$1 AND workspace_id=$2 AND day<$3', [where.tenantId, where.workspaceId, where.day.lt])).rowCount }) },
    });
    const scanExecution = { scanCursors: { findBySourceBinding: jest.fn(), save: jest.fn() },
      reporter: { reportSucceeded: jest.fn(), reportFailed: jest.fn() },
      scanJobIdForAttempt: () => 'scan', correlationId: 'fixture', causationId: 'fixture' };
    const projectionFor = (historical: boolean) => (buildLiveRuntime({ connection: { $transaction: transaction } as never,
      targets: [], includeGitHub: false, scanExecution, ...(historical ? { redditHistoricalBestEffort: true } : {})
    }).executeScan as unknown as { sourceEngagementProjection: { project(command: unknown): Promise<unknown> } }).sourceEngagementProjection;
    const command = { ...scope, scanJobId: 'scan', observedAt: new Date('2026-12-29T00:00:00Z'), samples: [] };
    await projectionFor(true).project(command);
    expect((await f.pool.query('SELECT count(*)::int AS n FROM engagement_observations')).rows[0].n).toBe(2);
    expect((await f.pool.query('SELECT count(*)::int AS n FROM engagement_rollups')).rows[0].n).toBe(2);
    await projectionFor(false).project(command); // Control: the ordinary live adapter performs retention.
    expect((await f.pool.query('SELECT count(*)::int AS n FROM engagement_observations')).rows[0].n).toBe(0);
    expect((await f.pool.query('SELECT count(*)::int AS n FROM engagement_rollups')).rows[0].n).toBe(0);
  } finally { await f.close(); }
});

sqlTest('preserves an existing source with missing feed and refuses mismatched source races', async () => {
  const f = await capturePostgresFixture(url!, randomUUID().replaceAll('-', ''));
  try {
    await f.pool.query('ALTER TABLE source_items ADD UNIQUE (tenant_id, workspace_id, provider_key, provider_item_id)');
    await f.pool.query('CREATE TABLE feed_items (tenant_id uuid, workspace_id uuid, interest_id uuid, dedupe_key text, source_item_id uuid, source_binding_id uuid, provider_key text)');
    const existingSourceId = randomUUID();
    await f.pool.query(`INSERT INTO source_items VALUES ($1,$2,$3,$4,'reddit','reddit:existing','https://example.test/existing',
      'Original','Original body',NULL,$5,$5,$5,$5,$5,'hash','hash','{}')`,
      [existingSourceId, scope.tenantId, scope.workspaceId, scope.sourceBindingId, observed]);
    await f.pool.query("INSERT INTO feed_items VALUES ($1,$2,$3,$4,NULL,$5,'rss')", [scope.tenantId, scope.workspaceId, scope.interestId, 'https://example.test/feed', scope.sourceBindingId]);
    const candidates = ['existing', 'feed', 'new'].map(id => ({ externalId: `reddit:${id}`, feedKey: `https://example.test/${id}`,
      canonicalUrl: `https://example.test/${id}`, publishedAt: observed.toISOString() }));
    const lookup = (candidate: typeof candidates) => readExistingRedditIdentities(f.client as never, scope, candidate);
    await expect(lookup(candidates)).rejects.toThrow('feed identity conflicts');
    await f.pool.query('DELETE FROM feed_items WHERE source_item_id IS NULL');
    expect(await lookup(candidates)).toEqual([]);
    await f.pool.query("INSERT INTO feed_items VALUES ($1,$2,$3,$4,NULL,$5,'rss')",
      [scope.tenantId, randomUUID(), scope.interestId, 'https://example.test/feed', scope.sourceBindingId]);
    await expect(lookup(candidates)).rejects.toThrow('feed identity conflicts');
    await f.pool.query('DELETE FROM feed_items WHERE source_item_id IS NULL');
    await f.pool.query("INSERT INTO feed_items VALUES ($1,$2,$3,$4,$5,$6,'rss')",
      [scope.tenantId, scope.workspaceId, scope.interestId, 'https://example.test/existing', existingSourceId, scope.sourceBindingId]);
    await expect(lookup(candidates)).rejects.toThrow('feed identity conflicts');
    await f.pool.query('DELETE FROM feed_items WHERE source_item_id=$1', [existingSourceId]);
    await f.pool.query("INSERT INTO feed_items VALUES ($1,$2,$3,$4,$5,$6,'reddit')",
      [scope.tenantId, scope.workspaceId, scope.interestId, 'https://example.test/different-key', existingSourceId, scope.sourceBindingId]);
    expect(await lookup(candidates)).toEqual(['reddit:existing']);
    await expect(lookup([{ ...candidates[0]!, canonicalUrl: 'https://example.test/wrong' }])).rejects.toThrow('feed identity conflicts');
    await expect(lookup([{ ...candidates[0]!, publishedAt: '2026-12-20T12:00:00.000Z' }])).rejects.toThrow('feed identity conflicts');
    await f.pool.query('DELETE FROM feed_items WHERE source_item_id=$1', [existingSourceId]);
    const fetcher = new RedditHistoricalMissingOnlyFetcher({ fetch: async () => ({ items: candidates.map(c => ({
      externalId: c.externalId, canonicalUrl: c.feedKey, title: 'incoming', body: 'incoming', publishedAt: observed })) }) },
      [scope], (_scope, values) => lookup([...values]));
    const result = await fetcher.fetch({ ...scope, scanJobId: 'scan', correlationId: 'fixture', sourceQuery: { mode: 'search', query: 'fixture' } });
    expect(result.items.map(i => i.externalId)).toEqual(['reddit:existing', 'reddit:feed', 'reddit:new']);
    const existing = SourceItem.ingest({ ...scope, id: randomUUID(), externalId: 'reddit:existing',
      canonicalUrl: 'https://example.test/existing', title: 'Changed', body: 'Changed', publishedAt: observed,
      ingestedAt: new Date('2026-12-29T00:00:00Z') });
    const repository = new PrismaSourceItemRepository(f.client, 'insert-missing-reddit');
    const preserved = await repository.saveBatch({ tenantId: scope.tenantId, workspaceId: scope.workspaceId,
      providerKey: 'reddit', items: [existing] });
    expect(preserved).toMatchObject({ inserted: 0, skippedDuplicates: 1,
      items: [{ mutationKind: 'unchanged', skipEngagementRefresh: true }] });
    expect(preserved.items[0]!.persistedItem.toSnapshot().body).toBe('Original body');
    for (const changed of [
      { sourceBindingId: randomUUID(), canonicalUrl: 'https://example.test/existing' },
      { sourceBindingId: scope.sourceBindingId, canonicalUrl: 'https://example.test/other' },
    ]) {
      const mismatched = SourceItem.ingest({ ...scope, ...changed, id: randomUUID(), externalId: 'reddit:existing',
        title: 'Changed', body: 'Changed', publishedAt: observed, ingestedAt: new Date('2026-12-29T00:00:00Z') });
      await expect(repository.saveBatch({ tenantId: scope.tenantId, workspaceId: scope.workspaceId,
        providerKey: 'reddit', items: [mismatched] })).rejects.toThrow('identity does not match');
    }
    // A concurrent source arrives after the lookup and before the serializable write.
    await f.pool.query(`INSERT INTO source_items VALUES ($1,$2,$3,$4,'reddit','reddit:new','https://example.test/new',
      'Raced','Retained body',NULL,$5::timestamptz + interval '1 day',$5,$5,$5,$5,'hash','hash','{}')`,
      [randomUUID(), scope.tenantId, scope.workspaceId, scope.sourceBindingId, observed]);
    const incoming = SourceItem.ingest({ ...scope, id: randomUUID(), externalId: 'reddit:new', canonicalUrl: 'https://example.test/new',
      title: 'Incoming', body: 'overwrite attempt', publishedAt: observed, ingestedAt: new Date('2026-12-29T00:00:00Z') });
    await expect(repository.saveBatch({ tenantId: scope.tenantId, workspaceId: scope.workspaceId,
      providerKey: 'reddit', items: [incoming] })).rejects.toThrow('identity does not match');
    const rows = await f.pool.query("SELECT provider_item_id, body FROM source_items ORDER BY provider_item_id");
    expect(rows.rows).toEqual([{ provider_item_id: 'reddit:existing', body: 'Original body' }, { provider_item_id: 'reddit:new', body: 'Retained body' }]);
  } finally { await f.close(); }
}, 20_000);

sqlTest('persists a new fixture item through the insert-only repository and feed projection', async () => {
  const operatorFixture = process.env.SYNTHETIC_REDDIT_ARTIFACT_DIR !== undefined;
  const f = await capturePostgresFixture(url!, operatorFixture ? '00000000000000000000000000000001' : randomUUID().replaceAll('-', ''));
  try {
    await f.pool.query('ALTER TABLE source_items ADD UNIQUE (tenant_id, workspace_id, provider_key, provider_item_id)');
    await f.pool.query(`CREATE TABLE feed_items (id uuid PRIMARY KEY, tenant_id uuid, workspace_id uuid,
      interest_id uuid, source_item_id uuid, source_binding_id uuid, provider_key text, dedupe_key text,
      canonical_url text, title text, body_preview text, author_handle text, published_at timestamptz,
      observed_at timestamptz, status text, created_at timestamptz DEFAULT now(), provider_metadata jsonb,
      UNIQUE (tenant_id,interest_id,dedupe_key))`);
    type FixtureTransaction = { sourceItem: object; $queryRaw<T>(query: TemplateStringsArray, ...values: unknown[]): Promise<T> };
    const base = f.client as unknown as { $transaction<T>(work: (tx: FixtureTransaction) => Promise<T>,
      options: { isolationLevel: 'Serializable' }): Promise<T> };
    const camel = (row: Record<string, unknown>) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()), value]));
    const client = { $transaction: (work: (tx: FixtureTransaction) => Promise<unknown>, options: { isolationLevel: 'Serializable' }) =>
      base.$transaction((tx: FixtureTransaction) => work({ ...tx, sourceItem: { ...tx.sourceItem,
        create: async ({ data }: { data: Record<string, unknown> }) => {
          const rows = await tx.$queryRaw<readonly Record<string, unknown>[]>`INSERT INTO source_items (id,tenant_id,workspace_id,source_binding_id,provider_key,provider_item_id,
            canonical_url,title,body,author_handle,published_at,observed_at,last_observed_at,content_updated_at,created_at,content_hash,provider_content_hash,metadata)
            VALUES (${data.id}::uuid,${data.tenantId}::uuid,${data.workspaceId}::uuid,${data.sourceBindingId}::uuid,${data.providerKey},${data.providerItemId},
            ${data.canonicalUrl},${data.title},${data.body},${data.authorHandle},${data.publishedAt},${data.observedAt},${data.lastObservedAt},
            ${data.contentUpdatedAt},now(),${data.contentHash},${data.providerContentHash},${JSON.stringify(data.metadata)}::jsonb) RETURNING *`;
          return camel(rows[0]!);
        }, update: () => { throw new Error('unexpected update'); } } }), options) };
    const provider = new RedditSourceProvider({
      listSubredditPosts: async () => ({ posts: [{ id: 'new', name: 't3_new', subreddit: 'example',
        title: 'Fixture', selftext: 'Fixture body', permalink: '/r/example/comments/new/fixture/',
        createdUtc: observed.getTime() / 1000, score: 10 }] }),
      searchPosts: async () => ({ posts: [] }),
      listPostComments: async () => { throw new Error('unexpected comment fetch'); },
    }, { getAccessToken: async () => 'fixture' });
    const context = { ...scope, scanJobId: 'scan', correlationId: 'fixture', config: { maxItems: 4,
      redditHistoricalBestEffort: true, targetPublishedWindow: { startInclusive: '2026-12-19T00:00:00.000Z',
        endExclusive: '2026-12-20T00:00:00.000Z', observedAt: '2026-12-29T00:00:00.000Z' },
      scanPasses: [{ mode: 'listing', subreddit: 'example', listing: 'top', maxItems: 2, includeComments: true }] } };
    const sourceQuery = { mode: 'search' as const, query: 'example top' };
    const providerResult = await provider.scan(provider.planScan(sourceQuery, context), context);
    const fetcher = new RedditHistoricalMissingOnlyFetcher({ fetch: async () => providerResult }, [scope],
      (target, candidates) => readExistingRedditIdentities(f.client as never, target, candidates));
    const fetched = await fetcher.fetch({ ...scope, scanJobId: 'scan', correlationId: 'fixture', sourceQuery });
    expect(fetched.items).toHaveLength(1);
    const item = SourceItem.ingest({ ...scope, ...fetched.items[0]!, id: randomUUID(), ingestedAt: new Date('2026-12-29T00:00:00Z') });
    const saved = await new PrismaSourceItemRepository(client as never, 'insert-only').saveBatch({ tenantId: scope.tenantId,
      workspaceId: scope.workspaceId, providerKey: 'reddit', items: [item] });
    expect(saved.inserted).toBe(1);
    const feedTx = { feedItem: {
      findFirst: async () => null,
      create: async ({ data }: { data: Record<string, unknown> }) => camel((await f.pool.query(`INSERT INTO feed_items VALUES
        ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,now(),$16) RETURNING *`,
      [data.id,data.tenantId,data.workspaceId,data.interestId,data.sourceItemId,data.sourceBindingId,data.providerKey,
        data.dedupeKey,data.canonicalUrl,data.title,data.bodyPreview,data.authorHandle,data.publishedAt,data.observedAt,data.status,JSON.stringify(data.providerMetadata)])).rows[0]),
      upsert: () => { throw new Error('unguarded upsert'); } },
      feedSignalBaselineSample: { deleteMany: async () => ({ count: 0 }), upsert: async () => ({}) } };
    const projection = new PrismaFeedProjectionAdapter({ ...feedTx,
      $transaction: async (work: (tx: typeof feedTx) => Promise<unknown>) => work(xInsertOnlyFeedTransaction(feedTx)) } as never, { generate: randomUUID });
    await expect(projection.project({ ...scope, sourceItems: [saved.items[0]!.persistedItem], snapshots: {
      interestQuerySnapshot: { interestId: scope.interestId, query: 'fixture' },
      sourceBindingSnapshot: { sourceBindingId: scope.sourceBindingId, providerKey: scope.providerKey, sourceQuery: { mode: 'search', query: 'fixture' } },
      workspaceScopeSnapshot: { tenantId: scope.tenantId, workspaceId: scope.workspaceId } } })).resolves.toMatchObject({ projected: 1 });
    // Model a competing writer appearing after the read: insert must fail, never update it.
    await expect(projection.project({ ...scope, sourceItems: [saved.items[0]!.persistedItem], snapshots: {
      interestQuerySnapshot: { interestId: scope.interestId, query: 'fixture' },
      sourceBindingSnapshot: { sourceBindingId: scope.sourceBindingId, providerKey: scope.providerKey, sourceQuery: { mode: 'search', query: 'fixture' } },
      workspaceScopeSnapshot: { tenantId: scope.tenantId, workspaceId: scope.workspaceId } } })).rejects.toMatchObject({ code: '23505' });
    // An existing source without a feed must be reused without updating the
    // source; only the missing projection is inserted.
    await f.pool.query('DELETE FROM feed_items');
    const recoveredFetch = await fetcher.fetch({ ...scope, scanJobId: 'repair-scan', correlationId: 'fixture', sourceQuery });
    expect(recoveredFetch.items).toHaveLength(1);
    const incoming = SourceItem.ingest({ ...scope, ...recoveredFetch.items[0]!, id: randomUUID(),
      title: 'Changed provider title', body: 'Changed provider body', ingestedAt: new Date('2026-12-29T01:00:00Z') });
    const recovered = await new PrismaSourceItemRepository(client as never, 'insert-missing-reddit')
      .saveBatch({ tenantId: scope.tenantId, workspaceId: scope.workspaceId, providerKey: 'reddit', items: [incoming] });
    expect(recovered).toMatchObject({ inserted: 0, skippedDuplicates: 1 });
    await expect(projection.project({ ...scope, sourceItems: [recovered.items[0]!.persistedItem], snapshots: {
      interestQuerySnapshot: { interestId: scope.interestId, query: 'fixture' },
      sourceBindingSnapshot: { sourceBindingId: scope.sourceBindingId, providerKey: scope.providerKey, sourceQuery: { mode: 'search', query: 'fixture' } },
      workspaceScopeSnapshot: { tenantId: scope.tenantId, workspaceId: scope.workspaceId } } })).resolves.toMatchObject({ projected: 1 });
    const rows = await f.pool.query('SELECT s.provider_item_id, f.body_preview FROM source_items s JOIN feed_items f ON f.source_item_id=s.id');
    expect(rows.rows).toEqual([{ provider_item_id: 'reddit:t3_new', body_preview: 'Fixture body' }]);
    if (process.env.SYNTHETIC_REDDIT_ARTIFACT_DIR !== undefined) {
      // Synthetic report exercises the real writer; its liveNetwork field models
      // production only. No external request is made by this fixture.
      const directory = process.env.SYNTHETIC_REDDIT_ARTIFACT_DIR;
      if (directory !== '/fixture/collection-reddit-20261219-00000000-0000-4000-8000-000000000001') throw new Error('Invalid synthetic output directory');
      const report = JSON.parse(readFileSync('ops/reddit-history-candidate/fixture-report.json', 'utf8')) as CleanRealDayCollectionReport;
      expect(report.targetWindow.providerCounts.reddit).toBe(rows.rowCount);
      writeCollectionArtifactAtomically({ path: join(directory, 'reader-summary-clean-real-day-collection.2026-12-19.v1.json'),
        report, expectedScope: readerSummaryProductionHistoryScope, requireExactDatePath: true, allowBestEffortReddit: true });
    }
  } finally {
    // The isolated operator fixture verifies retained rows before deleting its database.
    if (operatorFixture) await f.pool.end(); else await f.close();
  }
}, 20_000);
