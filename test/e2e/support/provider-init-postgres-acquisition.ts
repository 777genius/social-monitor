import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import type { Client } from 'pg';
import { CryptoIdGenerator, SystemClock, tenantId, workspaceId } from '@social-monitor/shared-kernel';
import { runWithTenantDatabaseAccess } from '@social-monitor/platform-persistence';
import { RedditRefreshTokenProvider } from '@social-monitor/ingestion/adapters/source/reddit/refresh-token-reddit-token-provider';
import { HttpReadabilityArticleContentExtractor } from '@social-monitor/ingestion/adapters/enrichment/http-readability-article-content-extractor';
import { PrismaScanJobRepository } from '@social-monitor/monitoring/adapters/persistence/prisma/prisma-scan-job.repository';
import type { PrismaIngestionWorkerConnection } from '../../../apps/ingestion-worker/src/adapters/persistence/prisma-ingestion-worker-connection';
import { executeCleanRealDayProviderAcquisition, type CleanRealDaySourceBindingTarget } from '../../../scripts/lib/clean-real-day-provider-acquisition';
import { ProductionCollectionScanJobReporter } from '../../../scripts/lib/production-collection-scan-job-reporter';
import type { GitHubTrendingDurableSnapshotReader } from '../../../scripts/lib/github-trending-durable-snapshot-reuse';
import type { SourceCursorRoleRouter } from './source-cursor-role-router';

type Fixture = Readonly<{ tenant: string; workspace: string; interest: string }>;

export const syntheticHackerNewsFetch = (requests: string[], unexpected: string[]) =>
  async (input: string | URL | Request): Promise<Response> => {
    const address = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    requests.push(address);
    if (address === 'https://hacker-news.firebaseio.com/v0/topstories.json') return new Response(JSON.stringify([7312345]), { status: 200 });
    if (address === 'https://hacker-news.firebaseio.com/v0/item/7312345.json') return new Response(JSON.stringify({ id: 7312345, type: 'story', title: 'Synthetic HN observation', by: 'synthetic', time: Math.floor(Date.now() / 1000), text: 'Synthetic fixture', score: 2, descendants: 0 }), { status: 200 });
    unexpected.push(address);
    throw new Error('Unexpected synthetic network request');
  };

/** Runs inside the existing verified disposable-cluster harness. Cursor uses
 * scoped synthetic roles; other Prisma operations use the fixture connection. */
export async function checkProviderInitPostgresAcquisition(
  admin: Client, connection: PrismaIngestionWorkerConnection, router: SourceCursorRoleRouter,
  databaseUrl: string, fixture: Fixture,
): Promise<void> {
  const url = new URL(databaseUrl), root = process.env.SOURCE_ISOLATION_TEST_PG_ROOT;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' || !url.port ||
      ['5432', '5433'].includes(url.port) || url.password || url.search || url.hash ||
      !/^test_source_isolation_[a-z0-9_]+$/.test(url.pathname.slice(1)) ||
      !root || !/^\/tmp\/TEST-source-isolation-pg\.[A-Za-z0-9]+$/.test(root) ||
      ![fixture.tenant, fixture.workspace, fixture.interest].every((value) => uuid.test(value))) {
    throw new Error('Invalid private provider initialization fixture');
  }
  const stat = lstatSync(root), data = lstatSync(`${root}/data`);
  if (!stat.isDirectory() || !data.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error('Private provider initialization directory custody mismatch');
  }
  const result = await admin.query<{ data: string; database: string; host: string; port: number; superuser: boolean }>(
    "SELECT current_setting('data_directory') AS data,current_database() AS database,inet_server_addr()::text AS host,inet_server_port() AS port, " +
    '(SELECT rolsuper FROM pg_roles WHERE rolname=session_user) AS superuser');
  const identity = result.rows[0];
  if (!identity || realpathSync(identity.data) !== realpathSync(`${root}/data`) || identity.database !== url.pathname.slice(1) ||
      !['127.0.0.1', '127.0.0.1/32'].includes(identity.host) || identity.port !== Number(url.port) || !identity.superuser) {
    throw new Error('Private provider initialization database identity mismatch');
  }
  const runtime = await runWithTenantDatabaseAccess({ tenantId: tenantId(fixture.tenant), workspaceId: workspaceId(fixture.workspace) },
    () => connection.$queryRaw<readonly { data: string; database: string; host: string; port: number }[]>`
      SELECT current_setting('data_directory') AS data,current_database() AS database,
        inet_server_addr()::text AS host,inet_server_port() AS port`);
  if (runtime.length !== 1 || realpathSync(runtime[0]!.data) !== realpathSync(`${root}/data`) ||
      runtime[0]!.database !== identity.database || runtime[0]!.host !== identity.host || runtime[0]!.port !== identity.port) {
    throw new Error('Private provider initialization Prisma identity mismatch');
  }
  const interest = await admin.query('SELECT 1 FROM interests WHERE id=$1 AND tenant_id=$2 AND workspace_id=$3',
    [fixture.interest, fixture.tenant, fixture.workspace]);
  if (interest.rowCount !== 1) throw new Error('Synthetic interest unavailable');
  const reddit = { provider: 'reddit' as const, binding: randomUUID(), policy: randomUUID() };
  const hn = { provider: 'hacker-news' as const, binding: randomUUID(), policy: randomUUID() };
  const provisioned: string[] = [];
  const savedReddit = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('REDDIT_')));
  const savedFetch = globalThis.fetch;
  let constructorSpy: jest.SpyInstance | undefined;
  let extractorSpy: jest.SpyInstance | undefined;
  let pending: ReturnType<typeof executeCleanRealDayProviderAcquisition> | undefined;
  let primary: unknown;
  const unexpected: string[] = [], requests: string[] = [];
  try {
    for (const source of [reddit, hn]) {
      let catalog = await admin.query<{ id: string }>('SELECT id::text FROM source_catalog_entries WHERE provider_key=$1', [source.provider]);
      if (catalog.rowCount === 0) {
        const id = randomUUID();
        await admin.query('INSERT INTO source_catalog_entries(id,provider_key,display_name,acquisition_mode,readiness,updated_at) VALUES ($1,$2,$2,$3,$4,now())', [id, source.provider, 'fixture', 'test']);
        catalog = await admin.query<{ id: string }>('SELECT id::text FROM source_catalog_entries WHERE id=$1', [id]);
      }
      if (catalog.rows.length !== 1) throw new Error('Synthetic catalog unavailable');
      const catalogId = catalog.rows[0]!.id;
      const profile = await admin.query('SELECT id FROM capability_profiles WHERE source_id=$1 AND version=1', [catalogId]);
      if (profile.rowCount === 0) await admin.query('INSERT INTO capability_profiles(id,source_id,version,schema_version,config) VALUES ($1,$2,1,1,$3)', [randomUUID(), catalogId, {}]);
      else if (profile.rowCount !== 1) throw new Error('Synthetic profile ambiguous');
      await admin.query('INSERT INTO source_bindings(id,tenant_id,workspace_id,interest_id,source_catalog_entry_id,capability_profile_version,status,config,updated_at) VALUES ($1,$2,$3,$4,$5,1,$6,$7,now())', [source.binding, fixture.tenant, fixture.workspace, fixture.interest, catalogId, 'ENABLED', {}]);
      await admin.query('INSERT INTO scan_policies(id,tenant_id,workspace_id,source_binding_id,interval_seconds,freshness_seconds,retry_budget,next_run_at,updated_at) VALUES ($1,$2,$3,$4,3600,3600,0,now(),now())', [source.policy, fixture.tenant, fixture.workspace, source.binding]);
      await router.provision(source.binding, source.provider);
      provisioned.push(source.binding);
    }
    for (const key of Object.keys(process.env)) if (key.startsWith('REDDIT_')) delete process.env[key];
    process.env.REDDIT_REFRESH_TOKEN_URL = 'http://example.invalid/synthetic';
    constructorSpy = jest.spyOn(RedditRefreshTokenProvider, 'fromEnvironment');
    extractorSpy = jest.spyOn(HttpReadabilityArticleContentExtractor.prototype, 'extract')
      .mockRejectedValue(new Error('No synthetic article HTTP'));
    globalThis.fetch = syntheticHackerNewsFetch(requests, unexpected) as typeof fetch;
    const reporter = new ProductionCollectionScanJobReporter(new PrismaScanJobRepository(connection), new CryptoIdGenerator(), new SystemClock());
    const target = (source: typeof reddit | typeof hn): CleanRealDaySourceBindingTarget => ({
      tenantId: fixture.tenant, workspaceId: fixture.workspace, interestId: fixture.interest, interestQuery: 'synthetic',
      sourceBindingId: source.binding, scanPolicyId: source.policy, providerKey: source.provider,
      config: { mode: source === hn ? 'listing' : 'search', limit: 1 },
      sourceQuery: source === hn ? { mode: 'listing', query: 'top' } : { mode: 'search', query: 'synthetic' },
    });
    const now = new Date(), day = now.toISOString().slice(0, 10);
    const nextDay = new Date(`${day}T00:00:00.000Z`); nextDay.setUTCDate(nextDay.getUTCDate() + 1);
    pending = executeCleanRealDayProviderAcquisition({ targets: [target(reddit), target(hn)], connection,
      durableSnapshotReader: {} as GitHubTrendingDurableSnapshotReader, requestedUtcDay: day,
      targetWindowEndedAt: nextDay, runStartedAt: now, waitForXReadiness: false,
      scanExecution: { scanCursors: router, reporter, scanJobIdForAttempt: (scope) => reporter.beginAttempt(scope),
        correlationId: 'synthetic-init-correlation', causationId: 'synthetic-init-request' } });
    const scans = await pending;
    if (scans.find((row) => row.providerKey === 'reddit')?.status !== 'failed' ||
        scans.find((row) => row.providerKey === 'hacker-news')?.status !== 'succeeded' ||
        !constructorSpy.mock.results.some((entry) => entry.type === 'throw')) throw new Error('Provider initialization outcome mismatch');
    const persisted = await admin.query<{ source: boolean; feed: boolean; cursor: boolean; reddit_cursor: boolean }>(
      'SELECT EXISTS(SELECT 1 FROM source_items WHERE tenant_id=$1 AND workspace_id=$2 AND source_binding_id=$3 AND provider_key=\'hacker-news\') AS source, '
      + 'EXISTS(SELECT 1 FROM feed_items WHERE tenant_id=$1 AND workspace_id=$2 AND source_binding_id=$3 AND provider_key=\'hacker-news\') AS feed, '
      + "EXISTS(SELECT 1 FROM cursor_checkpoints WHERE tenant_id=$1 AND workspace_id=$2 AND source_binding_id=$3 AND provider_key='hacker-news' AND length(cursor_payload->>'cursor')>0) AS cursor, "
      + 'EXISTS(SELECT 1 FROM cursor_checkpoints WHERE tenant_id=$1 AND workspace_id=$2 AND source_binding_id=$4) AS reddit_cursor',
      [fixture.tenant, fixture.workspace, hn.binding, reddit.binding]);
    if (!persisted.rows[0]?.source || !persisted.rows[0]?.feed || !persisted.rows[0]?.cursor || persisted.rows[0]?.reddit_cursor ||
        unexpected.length || requests.length < 2) throw new Error('Synthetic provider persistence or network assertion failed');
  } catch (error) { primary = error; }
  finally {
    if (pending) try { await pending; } catch (error) { if (primary === undefined) primary = error; }
    const failures: unknown[] = [];
    try { globalThis.fetch = savedFetch; constructorSpy?.mockRestore(); extractorSpy?.mockRestore();
      for (const key of Object.keys(process.env)) if (key.startsWith('REDDIT_')) delete process.env[key];
      Object.assign(process.env, savedReddit);
    } catch (error) { failures.push(error); }
    for (const binding of provisioned) try { await router.retire(binding); } catch (error) { failures.push(error); }
    if (failures.length) { router.markCustodyUnproven(); primary = new AggregateError([...(primary === undefined ? [] : [primary]), ...failures], 'Synthetic provider cleanup unproven'); }
  }
  if (primary !== undefined) throw primary;
}
