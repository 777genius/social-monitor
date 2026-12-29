import { randomBytes, randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { defaultPostgresRuntimePoolConfig, PostgresRuntimePoolRegistry, runWithTenantDatabaseAccess } from '@social-monitor/platform-persistence';
import { guardPostgresPoolCommitAcknowledgements } from '../../libs/platform/persistence/src/postgres-runtime-pool-commit-ack';
import { loadPrismaRuntimeClient } from '@social-monitor/platform-persistence/prisma-runtime-client';
import { redditHistoricalAtomicProjection } from './reddit-historical-atomic-projection';
import { assertSyntheticReceiptClosureSerializes, installSyntheticRedditReceipt, verifySyntheticTerminalReceipt } from './reddit-historical-receipt-prisma.spec-support';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FixedClock, tenantId, workspaceId } from '@social-monitor/shared-kernel';
import { SourceItem, createSourceBinding } from '@social-monitor/ingestion/domain';
import { PrismaSourceItemRepository } from '@social-monitor/ingestion/adapters/persistence/prisma/prisma-source-item.repository';
import { capturePostgresFixture } from '@social-monitor/ingestion/adapters/persistence/prisma/article-capture-postgres.spec-support';
import { PrismaFeedProjectionAdapter } from '@social-monitor/feed/adapters/persistence/prisma/prisma-feed-projection.adapter';
import { RedditSourceProvider } from '@social-monitor/ingestion/adapters/source/reddit/reddit-source.provider';
import { RedditHistoricalMissingOnlyFetcher, readExistingRedditIdentities } from './reddit-historical-missing-only';
import { xInsertOnlyFeedTransaction } from './x-historical-missing-only';
import { writeCollectionArtifactAtomically } from './reader-summary-clean-real-day-collection-artifact';
import { readerSummaryProductionHistoryScope } from './reader-summary-daily-maintenance-scope';
import { buildLiveRuntime } from './clean-real-day-provider-acquisition';
import { feedDedupeKeyForItem } from '@social-monitor/feed/adapters/persistence/feed-dedupe-key';
import { collectAndProjectScan } from '@social-monitor/ingestion/features/execute-scan/scan-collection-coordinator';
import { NOOP_SOURCE_CANDIDATE_MEMORY, noopConversationProjection, noopSourceEngagementProjection,
  noopSourceItemEnrichment, noopSourceItemMetadataProjection, type SourceFeedTransactionPort } from '@social-monitor/ingestion/ports';
import type { CleanRealDayCollectionReport } from './clean-real-day-collection-report';

const url = process.env.INGESTION_CAPTURE_TEST_DATABASE_URL;
const sqlTest = url === undefined ? it.skip : it;
const scope = { tenantId: tenantId('00000000-0000-7000-8000-000000006101'), workspaceId: workspaceId('00000000-0000-7000-8000-000000006102'),
  interestId: '30000000-0000-4000-8000-000000000003', sourceBindingId: '40000000-0000-4000-8000-000000000004', providerKey: 'reddit' };
const observed = new Date('2026-12-19T12:00:00Z');

sqlTest('atomically rolls back Reddit source insertion when a feed key is already occupied', async () => {
  const f = await capturePostgresFixture(url!, randomUUID().replaceAll('-', ''));
  const role = `test_reddit_atomic_${randomUUID().replaceAll('-', '')}`;
  let roleCreated = false;
  try {
    await f.pool.query('ALTER TABLE source_items ADD UNIQUE (tenant_id,workspace_id,provider_key,provider_item_id)');
    await f.pool.query(`CREATE TABLE feed_items (id uuid PRIMARY KEY,tenant_id uuid,workspace_id uuid,interest_id uuid,
      source_item_id uuid,source_binding_id uuid,provider_key text,dedupe_key text,canonical_url text,title text,
      body_preview text,author_handle text,published_at timestamptz,observed_at timestamptz,status text,
      created_at timestamptz DEFAULT now(),provider_metadata jsonb,UNIQUE (tenant_id,interest_id,dedupe_key))`);
    const schema = (await f.pool.query('SELECT current_schema() AS name')).rows[0].name as string;
    if (!/^capture_test_[a-f0-9]{32}$/.test(schema)) throw new Error('Unexpected synthetic schema');
    await f.pool.query(`CREATE ROLE "${role}" NOLOGIN NOBYPASSRLS`);
    roleCreated = true;
    await f.pool.query(`GRANT USAGE ON SCHEMA "${schema}" TO "${role}"`);
    await f.pool.query(`GRANT SELECT,INSERT ON source_items,feed_items TO "${role}"`);
    for (const table of ['source_items', 'feed_items']) {
      await f.pool.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY; ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
        CREATE POLICY fixture_workspace ON ${table} USING (tenant_id::text=current_setting('fixture.tenant',true)
          AND workspace_id::text=current_setting('fixture.workspace',true)) WITH CHECK
          (tenant_id::text=current_setting('fixture.tenant',true) AND workspace_id::text=current_setting('fixture.workspace',true))`);
    }
    const camel = (row: Record<string, unknown>) => Object.fromEntries(Object.entries(row).map(([key, value]) =>
      [key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()), value]));
    let failBaseline = false;
    let verifyHiddenConflict = true;
    let activeTransactionPid = 0;
    const baseline = async () => { if (failBaseline) throw new Error('synthetic baseline failure'); return { count: 0 }; };
    const connection = { $transaction: async (work: (tx: unknown) => Promise<unknown>) => {
      const db = await f.pool.connect();
      try {
        await db.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
        await db.query(`SET LOCAL ROLE "${role}"`);
        await db.query("SELECT set_config('fixture.tenant',$1,true),set_config('fixture.workspace',$2,true)", [scope.tenantId, scope.workspaceId]);
        activeTransactionPid = (await db.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
        if (verifyHiddenConflict) {
          const visibility = await db.query('SELECT current_user AS role, (SELECT count(*)::int FROM feed_items) AS visible');
          expect(visibility.rows[0]).toEqual({ role, visible: 0 });
        }
        const tx = { $executeRawUnsafe: async (query: string) => { await db.query(query); return 0; }, sourceItem: {
          findMany: async ({ where }: { where: { tenantId: string; workspaceId: string; providerKey: string; providerItemId: { in: string[] } } }) =>
            (await db.query('SELECT * FROM source_items WHERE tenant_id=$1 AND workspace_id=$2 AND provider_key=$3 AND provider_item_id=ANY($4)',
              [where.tenantId, where.workspaceId, where.providerKey, where.providerItemId.in])).rows.map(camel),
          create: async ({ data }: { data: Record<string, unknown> }) => camel((await db.query(`INSERT INTO source_items
            (id,tenant_id,workspace_id,source_binding_id,provider_key,provider_item_id,canonical_url,title,body,author_handle,published_at,
             observed_at,last_observed_at,content_updated_at,created_at,content_hash,provider_content_hash,metadata)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,now(),$15,$16,$17) RETURNING *`,
          [data.id,data.tenantId,data.workspaceId,data.sourceBindingId,data.providerKey,data.providerItemId,data.canonicalUrl,data.title,data.body,
            data.authorHandle,data.publishedAt,data.observedAt,data.lastObservedAt,data.contentUpdatedAt,data.contentHash,data.providerContentHash,
            JSON.stringify(data.metadata)])).rows[0]),
        }, feedItem: {
          findFirst: async ({ where }: { where: { tenantId: string; workspaceId: string; interestId: string; sourceItemId: string } }) => {
            const rows = (await db.query('SELECT * FROM feed_items WHERE tenant_id=$1 AND workspace_id=$2 AND interest_id=$3 AND source_item_id=$4',
              [where.tenantId,where.workspaceId,where.interestId,where.sourceItemId])).rows;
            return rows.length === 0 ? null : camel(rows[0]);
          },
          create: async ({ data }: { data: Record<string, unknown> }) => camel((await db.query(`INSERT INTO feed_items
            (id,tenant_id,workspace_id,interest_id,source_item_id,source_binding_id,provider_key,dedupe_key,canonical_url,title,body_preview,
             author_handle,published_at,observed_at,status,provider_metadata) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`,
          [data.id,data.tenantId,data.workspaceId,data.interestId,data.sourceItemId,data.sourceBindingId,data.providerKey,data.dedupeKey,
            data.canonicalUrl,data.title,data.bodyPreview,data.authorHandle,data.publishedAt,data.observedAt,data.status,JSON.stringify(data.providerMetadata)])).rows[0]),
        }, feedSignalBaselineSample: { deleteMany: baseline, upsert: baseline } };
        const result = await work(tx);
        await db.query('COMMIT');
        return result;
      } catch (error) { await db.query('ROLLBACK'); throw error; }
      finally { db.release(); }
    } };
    const item = SourceItem.ingest({ ...scope, id: randomUUID(), externalId: 'reddit:atomic',
      canonicalUrl: 'https://example.test/atomic', title: 'Fixture', body: 'Fixture', publishedAt: observed,
      ingestedAt: new Date('2026-12-29T00:00:00Z') });
    const dedupeKey = feedDedupeKeyForItem({ canonicalUrl: item.toSnapshot().canonicalUrl, sourceBindingId: scope.sourceBindingId });
    await f.pool.query(`INSERT INTO feed_items(id,tenant_id,workspace_id,interest_id,source_item_id,source_binding_id,provider_key,
      dedupe_key,canonical_url,title,body_preview,published_at,observed_at,status,provider_metadata)
      VALUES ($1,$2,$3,$4,$5,$6,'rss',$7,'https://example.test/other','Other','Other',$8,$8,'VISIBLE','{}')`,
    [randomUUID(),scope.tenantId,randomUUID(),scope.interestId,randomUUID(),randomUUID(),dedupeKey,observed]);
    const runtime = buildLiveRuntime({ connection: connection as never, targets: [], includeGitHub: false,
      redditHistoricalBestEffort: true, scanExecution: { scanCursors: { findBySourceBinding: jest.fn(), save: jest.fn() },
        reporter: { reportSucceeded: jest.fn(), reportFailed: jest.fn() },
        scanJobIdForAttempt: () => 'scan', correlationId: 'fixture', causationId: 'fixture' } });
    const atomic = (runtime.executeScan as unknown as { sourceFeedTransaction: SourceFeedTransactionPort }).sourceFeedTransaction;
    expect(atomic).toBeDefined();
    const command = { ...scope, scanJobId: 'scan', correlationId: 'fixture', sourceQuery: { mode: 'search', query: 'fixture' } } as never;
    const binding = createSourceBinding(scope);
    const lease = { ...scope, scanJobId: 'scan', workerId: 'fixture', fencingToken: 'fixture',
      expiresAt: new Date('2026-12-30T00:00:00Z') } as never;
    const collect = () => collectAndProjectScan(command, binding, lease, {
      sourceFetcher: { fetch: async () => ({ items: [{ externalId: 'reddit:atomic', canonicalUrl: 'https://example.test/atomic',
        title: 'Fixture', body: 'Fixture', publishedAt: observed }] }) },
      sourceItems: { saveBatch: async () => { throw new Error('outside transaction'); } },
      feedProjection: { project: async () => { throw new Error('outside transaction'); } },
      sourceFeedTransaction: atomic, scanCursors: { findBySourceBinding: async () => null, save: async () => {} },
      sourceItemMetadataProjection: noopSourceItemMetadataProjection, sourceItemEnrichment: noopSourceItemEnrichment,
      conversationProjection: noopConversationProjection, candidateMemory: NOOP_SOURCE_CANDIDATE_MEMORY,
      sourceEngagementProjection: noopSourceEngagementProjection, ids: { generate: randomUUID },
      clock: new FixedClock(new Date('2026-12-29T00:00:00Z')),
    });
    await expect(collect()).rejects.toMatchObject({ code: '23505' });
    verifyHiddenConflict = false;
    expect((await f.pool.query('SELECT count(*)::int AS n FROM source_items')).rows[0].n).toBe(0);
    expect((await f.pool.query('SELECT provider_key FROM feed_items')).rows).toEqual([{ provider_key: 'rss' }]);
    await f.pool.query('DELETE FROM feed_items');
    const blocker = await f.pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query(`INSERT INTO feed_items(id,tenant_id,workspace_id,interest_id,source_item_id,source_binding_id,provider_key,
        dedupe_key,canonical_url,title,body_preview,published_at,observed_at,status,provider_metadata)
        VALUES ($1,$2,$3,$4,$5,$6,'rss',$7,'https://example.test/other','Other','Other',$8,$8,'VISIBLE','{}')`,
      [randomUUID(),scope.tenantId,randomUUID(),scope.interestId,randomUUID(),randomUUID(),dedupeKey,observed]);
      activeTransactionPid = 0;
      const waiting = collect().then(() => ({ error: null }), error => ({ error }));
      let waitingOnLock = false;
      for (let attempt = 0; attempt < 40 && !waitingOnLock; attempt += 1) {
        if (activeTransactionPid !== 0) {
          const state = await f.pool.query('SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1', [activeTransactionPid]);
          waitingOnLock = state.rows[0]?.wait_event_type === 'Lock';
        }
        if (!waitingOnLock) await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(waitingOnLock).toBe(true);
      await f.pool.query(`INSERT INTO source_items(id,tenant_id,workspace_id,source_binding_id,provider_key,provider_item_id,
        canonical_url,title,body,published_at,observed_at,last_observed_at,content_updated_at,created_at,content_hash,provider_content_hash,metadata)
        VALUES ($1,$2,$3,$4,'rss','rss:healthy','https://example.test/rss','Healthy','Healthy',$5,$5,$5,$5,$5,'fixture','fixture','{}')`,
      [randomUUID(),scope.tenantId,scope.workspaceId,randomUUID(),observed]);
      const outcome = await waiting;
      expect(outcome.error).toMatchObject({ code: '55P03' });
      expect((await f.pool.query('SELECT provider_key FROM source_items')).rows).toEqual([{ provider_key: 'rss' }]);
    } finally { await blocker.query('ROLLBACK'); blocker.release(); }
    await f.pool.query("DELETE FROM source_items WHERE provider_key='rss'");
    failBaseline = true;
    await expect(collect()).rejects.toThrow('synthetic baseline failure');
    expect((await f.pool.query('SELECT count(*)::int AS n FROM source_items')).rows[0].n).toBe(0);
    expect((await f.pool.query('SELECT count(*)::int AS n FROM feed_items')).rows[0].n).toBe(0);
    failBaseline = false;
    await expect(collect()).resolves.toMatchObject({ projectionResult: { projected: 1 } });
    expect((await f.pool.query('SELECT count(*)::int AS n FROM source_items')).rows[0].n).toBe(1);
    expect((await f.pool.query('SELECT provider_key FROM feed_items')).rows).toEqual([{ provider_key: 'reddit' }]);
    const before = (await f.pool.query('SELECT id,title,body,observed_at,content_hash FROM source_items')).rows[0];
    await f.pool.query('DELETE FROM feed_items');
    await expect(collect()).resolves.toMatchObject({ saveResult: { inserted: 0 }, projectionResult: { projected: 1 } });
    expect((await f.pool.query('SELECT id,title,body,observed_at,content_hash FROM source_items')).rows[0]).toEqual(before);
    expect((await f.pool.query('SELECT source_item_id FROM feed_items')).rows[0].source_item_id).toBe(before.id);
  } finally {
    try {
      if (roleCreated) await f.pool.query(`DROP OWNED BY "${role}"; DROP ROLE "${role}"`);
    } finally { await f.close(); }
  }
}, 20_000);

sqlTest('runs atomic Reddit projection through the guarded Prisma runtime', async () => {
  const f = await capturePostgresFixture(url!, randomUUID().replaceAll('-', ''));
  const schema = (await f.pool.query('SELECT current_schema() AS name')).rows[0].name as string;
  const Client = loadPrismaRuntimeClient<new (options: { adapter: PrismaPg }) => { $disconnect(): Promise<void> }>();
  const role = `test_reddit_runtime_${randomUUID().replaceAll('-', '')}`;
  const receiptOwner = `test_reddit_receipt_${randomUUID().replaceAll('-', '')}`;
  const receiptAttempt = randomUUID();
  const writerPassword = randomBytes(24).toString('hex');
  const receiptDirectory = mkdtempSync(join(tmpdir(), 'TEST-reddit-terminal-receipt-'));
  let roleCreated = false;
  let lease: Awaited<ReturnType<PostgresRuntimePoolRegistry['acquire']>> | undefined;
  try {
    await f.pool.query(`ALTER TABLE source_items ADD COLUMN raw_pointer text,
      ADD COLUMN schema_version integer NOT NULL DEFAULT 1,
      ALTER COLUMN created_at SET DEFAULT now(), ADD UNIQUE (tenant_id,workspace_id,provider_key,provider_item_id);
      CREATE TYPE "FeedItemStatus" AS ENUM ('VISIBLE','HIDDEN');
      CREATE TABLE feed_items (id uuid PRIMARY KEY,tenant_id uuid,workspace_id uuid,interest_id uuid,
        source_item_id uuid,source_binding_id uuid,provider_key text,dedupe_key text,canonical_url text,title text,
        body_preview text,author_handle text,published_at timestamptz,observed_at timestamptz,status "FeedItemStatus",
        created_at timestamptz DEFAULT now(),updated_at timestamptz NOT NULL,provider_metadata jsonb,
        UNIQUE (tenant_id,interest_id,dedupe_key));
      CREATE TABLE source_item_engagement_snapshots (tenant_id uuid,workspace_id uuid,source_item_id uuid,
        provider_key text,score bigint,comments bigint,likes bigint,reposts bigint,replies bigint,quotes bigint,
        bookmarks bigint,impressions bigint,views bigint,points bigint,stars bigint,forks bigint,stars_gained bigint,
        provider_rank integer,upvote_ratio_bps integer,metrics_hash text,first_observed_at timestamptz,
        last_observed_at timestamptz,last_changed_at timestamptz,last_observation_at timestamptz,
        next_observation_due_at timestamptz,schema_version integer,created_at timestamptz,updated_at timestamptz,
        PRIMARY KEY (tenant_id,workspace_id,source_item_id));
      CREATE TABLE feed_signal_baseline_samples (id uuid PRIMARY KEY,tenant_id uuid,workspace_id uuid,interest_id uuid,
        feed_item_id uuid,provider_key text,source_key text,content_type text,strength double precision,
        published_at timestamptz,observed_at timestamptz,created_at timestamptz DEFAULT now(),updated_at timestamptz,
        UNIQUE (tenant_id,workspace_id,feed_item_id));`);
    await f.pool.query(`CREATE ROLE "${role}" LOGIN NOBYPASSRLS PASSWORD '${writerPassword}'`);
    roleCreated = true;
    await f.pool.query(`GRANT USAGE ON SCHEMA "${schema}" TO "${role}"`);
    await f.pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON source_items, feed_items,
      source_item_engagement_snapshots, feed_signal_baseline_samples TO "${role}"`);
    for (const table of ['source_items', 'feed_items', 'source_item_engagement_snapshots', 'feed_signal_baseline_samples']) {
      await f.pool.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY; ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
        CREATE POLICY fixture_workspace ON ${table} USING (tenant_id::text=current_setting('social_monitor.tenant_id',true)
          AND workspace_id::text=current_setting('social_monitor.workspace_id',true)) WITH CHECK
          (tenant_id::text=current_setting('social_monitor.tenant_id',true) AND workspace_id::text=current_setting('social_monitor.workspace_id',true))`);
    }
    const prove = await installSyntheticRedditReceipt(f.pool, schema, role, receiptOwner, scope, receiptAttempt);
    const writerUrl = new URL(url!);
    writerUrl.username = role;
    writerUrl.password = writerPassword;
    const registry = new PostgresRuntimePoolRegistry({
      createPool: config => guardPostgresPoolCommitAcknowledgements(new Pool({ ...config, min: 0, max: 1,
        options: `-c search_path=${schema}` })),
      createAdapter: pool => new PrismaPg(pool, { schema, disposeExternalPool: false }),
    });
    lease = await registry.acquire(defaultPostgresRuntimePoolConfig(writerUrl.toString(), 'ingestion-worker'), Client);
    const atomic = redditHistoricalAtomicProjection(lease.client as never, { generate: randomUUID });
    const binding = createSourceBinding(scope);
    let externalId = 'reddit:prisma';
    const collect = () => runWithTenantDatabaseAccess(scope, () => collectAndProjectScan({ ...scope, scanJobId: 'scan', correlationId: 'fixture',
      sourceQuery: { mode: 'search', query: 'fixture' } } as never, binding,
    { ...scope, scanJobId: 'scan', workerId: 'fixture', fencingToken: 'fixture',
      expiresAt: new Date('2026-12-30T00:00:00Z') } as never, {
      sourceFetcher: { fetch: async () => ({ items: [{ externalId, canonicalUrl: 'https://example.test/prisma',
        title: 'Fixture', body: 'Fixture', publishedAt: observed }] }) },
      sourceItems: { saveBatch: async () => { throw new Error('outside transaction'); } },
      feedProjection: { project: async () => { throw new Error('outside transaction'); } },
      sourceFeedTransaction: atomic, scanCursors: { findBySourceBinding: async () => null, save: async () => {} },
      sourceItemMetadataProjection: noopSourceItemMetadataProjection, sourceItemEnrichment: noopSourceItemEnrichment,
      conversationProjection: noopConversationProjection, candidateMemory: NOOP_SOURCE_CANDIDATE_MEMORY,
      sourceEngagementProjection: noopSourceEngagementProjection, ids: { generate: randomUUID },
      clock: new FixedClock(new Date('2026-12-29T00:00:00Z')),
    }));
    await expect(collect()).resolves.toMatchObject({ projectionResult: { projected: 1 } });
    expect(await prove(1, 1)).toBe(true);
    expect(await prove(2, 1)).toBe(false);
    expect(await prove(1, 1, randomUUID())).toBe(false);
    const artifactDirectory = join(receiptDirectory, `collection-reddit-20261219-${receiptAttempt}`);
    mkdirSync(artifactDirectory);
    const artifact = join(artifactDirectory, 'reader-summary-clean-real-day-collection.2026-12-19.v1.json');
    const report = readFileSync('ops/reddit-history-candidate/fixture-report.json', 'utf8');
    writeFileSync(artifact, report);
    const terminalProof = (workspace = scope.workspaceId) => verifySyntheticTerminalReceipt(artifact, url!, schema,
      receiptOwner, { ...scope, workspaceId: workspace });
    expect(terminalProof()).toBe(0);
    expect(terminalProof(randomUUID() as typeof scope.workspaceId)).not.toBe(0);
    const otherDirectory = join(receiptDirectory, `collection-reddit-20261219-${randomUUID()}`);
    mkdirSync(otherDirectory);
    const otherArtifact = join(otherDirectory, 'reader-summary-clean-real-day-collection.2026-12-19.v1.json');
    writeFileSync(otherArtifact, report);
    expect(verifySyntheticTerminalReceipt(otherArtifact, url!, schema, receiptOwner, scope)).not.toBe(0);
    writeFileSync(artifact, report.replace('"projected":1', '"projected":2'));
    expect(terminalProof()).not.toBe(0);
    writeFileSync(artifact, report);
    const guarded = lease.client as unknown as { $transaction<T>(op: (tx: {
      $queryRawUnsafe<T>(sql: string): Promise<T> }) => Promise<T>): Promise<T> };
    const visibility = () => guarded.$transaction(tx => tx.$queryRawUnsafe<{ role: string; visible: bigint }[]>(
      'SELECT current_user AS role, (SELECT count(*) FROM source_items) AS visible'));
    const session = () => guarded.$transaction(tx => tx.$queryRawUnsafe<{ role: string }[]>('SELECT session_user AS role'));
    await expect(session()).resolves.toEqual([{ role }]);
    await expect(runWithTenantDatabaseAccess(scope, () => guarded.$transaction(
      tx => tx.$queryRawUnsafe('SELECT * FROM events')))).rejects.toThrow();
    await expect(visibility()).resolves.toEqual([{ role, visible: 0n }]);
    await expect(runWithTenantDatabaseAccess(scope, visibility)).resolves.toEqual([{ role, visible: 1n }]);
    await expect(runWithTenantDatabaseAccess({ ...scope, workspaceId: randomUUID() }, visibility))
      .resolves.toEqual([{ role, visible: 0n }]);
    const unrelatedId = randomUUID();
    await f.pool.query(`INSERT INTO source_items (id,tenant_id,workspace_id,source_binding_id,provider_key,provider_item_id,
      canonical_url,title,body,author_handle,published_at,observed_at,last_observed_at,content_updated_at,content_hash,
      provider_content_hash,metadata) SELECT $1,tenant_id,workspace_id,source_binding_id,provider_key,'reddit:other-writer',
      canonical_url,title,body,author_handle,published_at,observed_at,last_observed_at,content_updated_at,content_hash,
      provider_content_hash,metadata FROM source_items WHERE provider_item_id='reddit:prisma'`, [unrelatedId]);
    expect(await prove(1, 1)).toBe(true);
    expect(await prove(2, 1)).toBe(false);
    expect(terminalProof()).toBe(0);
    await f.pool.query('DELETE FROM source_items WHERE id=$1', [unrelatedId]);
    externalId = 'reddit:conflict';
    await expect(collect()).rejects.toMatchObject({ code: 'P2002' });
    expect(await prove(1, 1)).toBe(true); // The failed transaction left no receipt event.
    expect(terminalProof()).toBe(0);
    expect((await f.pool.query('SELECT provider_item_id FROM source_items')).rows).toEqual([{ provider_item_id: 'reddit:prisma' }]);
    expect((await f.pool.query('SELECT count(*)::int AS n FROM feed_items')).rows[0].n).toBe(1);
    await assertSyntheticReceiptClosureSerializes(f.pool, schema, role, scope, randomUUID());
  } finally {
    try {
      await lease?.close();
      if (roleCreated) await f.pool.query(`DROP OWNED BY "${role}"; DROP ROLE "${role}"`);
      if ((await f.pool.query('SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=$1) AS present', [receiptOwner])).rows[0].present) {
        await f.pool.query(`DROP OWNED BY "${receiptOwner}" CASCADE; DROP ROLE "${receiptOwner}"`);
      }
    }
    finally { await f.close(); rmSync(receiptDirectory, { recursive: true, force: true }); }
  }
}, 20_000);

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
