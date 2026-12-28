import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import type { Client } from 'pg';
import { CryptoIdGenerator, SystemClock, tenantId, workspaceId } from '@social-monitor/shared-kernel';
import { runWithTenantDatabaseAccess } from '@social-monitor/platform-persistence';
import { RegistrySourceFetcherAdapter } from '@social-monitor/ingestion/adapters/source/registry-source-fetcher.adapter';
import { HttpReadabilityArticleContentExtractor } from '@social-monitor/ingestion/adapters/enrichment/http-readability-article-content-extractor';
import { PrismaScanJobRepository } from '@social-monitor/monitoring/adapters/persistence/prisma/prisma-scan-job.repository';
import type { PrismaIngestionWorkerConnection } from '../../../apps/ingestion-worker/src/adapters/persistence/prisma-ingestion-worker-connection';
import { executeCleanRealDayProviderAcquisition, type CleanRealDaySourceBindingTarget } from '../../../scripts/lib/clean-real-day-provider-acquisition';
import { ProductionCollectionScanJobReporter } from '../../../scripts/lib/production-collection-scan-job-reporter';
import type { GitHubTrendingDurableSnapshotReader } from '../../../scripts/lib/github-trending-durable-snapshot-reuse';
import type { SourceCursorRoleRouter } from './source-cursor-role-router';

type Fixture = Readonly<{ tenant: string; workspace: string; interest: string }>;

/** Run only against the caller's verified private DB; fixture rows remain there.
 * Cursor calls use source logins; other Prisma writes use the shared fixture
 * connection, so this does not prove full source-role or process isolation. */
export async function checkParallelSourcePostgresAcquisition(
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
    throw new Error('Invalid private acquisition fixture');
  }
  const rootStat = lstatSync(root), dataStat = lstatSync(`${root}/data`);
  if (!rootStat.isDirectory() || !dataStat.isDirectory() || rootStat.uid !== process.getuid?.() || (rootStat.mode & 0o077) !== 0) {
    throw new Error('Private acquisition directory custody mismatch');
  }
  const identity = await admin.query<{ data: string; database: string; host: string; port: number; superuser: boolean }>(
    "SELECT current_setting('data_directory') AS data,current_database() AS database,inet_server_addr()::text AS host,inet_server_port() AS port, " +
    '(SELECT rolsuper FROM pg_roles WHERE rolname=session_user) AS superuser');
  const actual = identity.rows[0];
  if (!actual || realpathSync(actual.data) !== realpathSync(`${root}/data`) || actual.database !== url.pathname.slice(1) ||
      !['127.0.0.1', '127.0.0.1/32'].includes(actual.host) || actual.port !== Number(url.port) || !actual.superuser) {
    throw new Error('Private acquisition database identity mismatch');
  }
  const runtimeIdentity = await runWithTenantDatabaseAccess(
    { tenantId: tenantId(fixture.tenant), workspaceId: workspaceId(fixture.workspace) },
    () => connection.$queryRaw<readonly { data: string; database: string; host: string; port: number }[]>`
      SELECT current_setting('data_directory') AS data,current_database() AS database,
        inet_server_addr()::text AS host,inet_server_port() AS port`,
  );
  if (runtimeIdentity.length !== 1 || realpathSync(runtimeIdentity[0]!.data) !== realpathSync(`${root}/data`) ||
      runtimeIdentity[0]!.database !== actual.database || runtimeIdentity[0]!.host !== actual.host || runtimeIdentity[0]!.port !== actual.port) {
    throw new Error('Private acquisition Prisma identity mismatch');
  }
  const ownsInterest = await admin.query('SELECT 1 FROM interests WHERE id=$1 AND tenant_id=$2 AND workspace_id=$3',
    [fixture.interest, fixture.tenant, fixture.workspace]);
  if (ownsInterest.rowCount !== 1) throw new Error('Synthetic acquisition interest unavailable');
  const a = { provider: 'reddit' as const, binding: randomUUID(), policy: randomUUID() };
  const b = { provider: 'hacker-news' as const, binding: randomUUID(), policy: randomUUID() };
  const provisioned: string[] = [];
  let releaseHeld!: () => void, markHeld!: () => void;
  const held = new Promise<void>((resolve) => { releaseHeld = resolve; });
  const started = new Promise<void>((resolve) => { markHeld = resolve; });
  let fetchHeld = false;
  let pending: Promise<Awaited<ReturnType<typeof executeCleanRealDayProviderAcquisition>>> | undefined;
  const savedFetch = globalThis.fetch, savedAdapterFetch = RegistrySourceFetcherAdapter.prototype.fetch;
  const savedExtract = HttpReadabilityArticleContentExtractor.prototype.extract;
  const network = jest.fn().mockRejectedValue(new Error('Unexpected synthetic network'));
  let changedMocks = false;
  let primaryError: unknown;
  try {
    for (const source of [a, b]) {
      let catalog = await admin.query<{ id: string }>('SELECT id::text FROM source_catalog_entries WHERE provider_key=$1', [source.provider]);
      if (catalog.rowCount === 0) {
        const id = randomUUID();
        await admin.query('INSERT INTO source_catalog_entries(id,provider_key,display_name,acquisition_mode,readiness,updated_at) VALUES ($1,$2,$2,$3,$4,now())',
          [id, source.provider, 'fixture', 'test']);
        catalog = await admin.query<{ id: string }>('SELECT id::text FROM source_catalog_entries WHERE id=$1', [id]);
      }
      if (catalog.rows.length !== 1) throw new Error('Synthetic acquisition catalog unavailable');
      const catalogId = catalog.rows[0]!.id;
      const profile = await admin.query('SELECT id FROM capability_profiles WHERE source_id=$1 AND version=1', [catalogId]);
      if (profile.rowCount === 0) await admin.query('INSERT INTO capability_profiles(id,source_id,version,schema_version,config) VALUES ($1,$2,1,1,$3)', [randomUUID(), catalogId, {}]);
      else if (profile.rowCount !== 1) throw new Error('Synthetic acquisition profile ambiguous');
      await admin.query('INSERT INTO source_bindings(id,tenant_id,workspace_id,interest_id,source_catalog_entry_id,capability_profile_version,status,config,updated_at) VALUES ($1,$2,$3,$4,$5,1,$6,$7,now())',
        [source.binding, fixture.tenant, fixture.workspace, fixture.interest, catalogId, 'ENABLED', {}]);
      await admin.query('INSERT INTO scan_policies(id,tenant_id,workspace_id,source_binding_id,interval_seconds,freshness_seconds,retry_budget,next_run_at,updated_at) VALUES ($1,$2,$3,$4,3600,3600,0,now(),now())',
        [source.policy, fixture.tenant, fixture.workspace, source.binding]);
      await router.provision(source.binding, source.provider);
      provisioned.push(source.binding);
    }
    changedMocks = true;
    globalThis.fetch = network as typeof fetch;
    RegistrySourceFetcherAdapter.prototype.fetch = async (command) => {
      if (command.sourceBindingId === a.binding) { fetchHeld = true; markHeld(); await held; fetchHeld = false; }
      else if (command.sourceBindingId !== b.binding) throw new Error('Unexpected synthetic source');
      const isB = command.sourceBindingId === b.binding;
      return { items: [{ externalId: `synthetic-parallel-${command.sourceBindingId}`,
        canonicalUrl: `https://example.test/parallel-${command.sourceBindingId}`,
        title: 'Synthetic', body: 'Synthetic', publishedAt: new Date() }],
      nextCursor: isB ? 'synthetic-parallel-b-cursor' : 'synthetic-parallel-a-cursor', warnings: [] };
    };
    HttpReadabilityArticleContentExtractor.prototype.extract = jest.fn().mockRejectedValue(new Error('No synthetic HTTP'));
    const clock = new SystemClock(), ids = new CryptoIdGenerator();
    const reporter = new ProductionCollectionScanJobReporter(new PrismaScanJobRepository(connection), ids, clock);
    const target = (source: typeof a | typeof b): CleanRealDaySourceBindingTarget => ({
      tenantId: fixture.tenant, workspaceId: fixture.workspace, interestId: fixture.interest, interestQuery: 'synthetic',
      sourceBindingId: source.binding, scanPolicyId: source.policy, providerKey: source.provider,
      config: { mode: 'search', limit: 1 }, sourceQuery: { mode: 'search', query: 'synthetic' },
    });
    const now = new Date(), day = now.toISOString().slice(0, 10);
    const nextDay = new Date(`${day}T00:00:00.000Z`); nextDay.setUTCDate(nextDay.getUTCDate() + 1);
    pending = executeCleanRealDayProviderAcquisition({ targets: [target(a), target(b)], connection,
      durableSnapshotReader: {} as GitHubTrendingDurableSnapshotReader, requestedUtcDay: day,
      targetWindowEndedAt: nextDay, runStartedAt: now, waitForXReadiness: false, parallelInitialSources: true,
      scanExecution: { scanCursors: router, reporter, scanJobIdForAttempt: (scope) => reporter.beginAttempt(scope),
        correlationId: 'synthetic-parallel-correlation', causationId: 'synthetic-parallel-request' } });
    let settled = false;
    void pending.then(() => { settled = true; }, () => { settled = true; });
    const deadline = Date.now() + 10_000;
    let startedA = false;
    void started.then(() => { startedA = true; });
    let found = false;
    while (Date.now() < deadline && !settled) {
      const progress = await admin.query<{ source: boolean; feed: boolean; cursor: boolean }>(
        'SELECT EXISTS(SELECT 1 FROM source_items WHERE tenant_id=$1 AND workspace_id=$2 AND source_binding_id=$3) AS source, '
        + 'EXISTS(SELECT 1 FROM feed_items WHERE tenant_id=$1 AND workspace_id=$2 AND source_binding_id=$3) AS feed, '
        + "EXISTS(SELECT 1 FROM cursor_checkpoints WHERE tenant_id=$1 AND workspace_id=$2 AND source_binding_id=$3 AND cursor_payload->>'cursor'='synthetic-parallel-b-cursor') AS cursor",
      [fixture.tenant, fixture.workspace, b.binding]);
      if (progress.rows[0]?.source && progress.rows[0]?.feed && progress.rows[0]?.cursor) { found = true; break; }
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
    if (!found || !startedA || !fetchHeld) throw new Error('Independent source did not persist while the first fetch was held');
    if (network.mock.calls.length !== 0) throw new Error('Synthetic acquisition attempted network access');
  } catch (error) { primaryError = error; }
  finally {
    releaseHeld();
    if (pending) {
      try {
        const results = await pending;
        if (!results.some((result) => result.providerKey === b.provider && result.status === 'succeeded')) {
          const error = new Error('Synthetic independent acquisition did not succeed');
          primaryError = primaryError === undefined ? error : new AggregateError([primaryError, error], 'Synthetic acquisition and cleanup failed');
        }
      } catch (error) {
        primaryError = primaryError === undefined ? error : new AggregateError([primaryError, error], 'Synthetic acquisition and cleanup failed');
      }
    }
    if (changedMocks && network.mock.calls.length !== 0) {
      const error = new Error('Synthetic acquisition attempted network access');
      primaryError = primaryError === undefined ? error : new AggregateError([primaryError, error], 'Synthetic acquisition network failure');
    }
    const failures: unknown[] = [];
    if (changedMocks) {
      try { globalThis.fetch = savedFetch; } catch (error) { failures.push(error); }
      try { RegistrySourceFetcherAdapter.prototype.fetch = savedAdapterFetch; } catch (error) { failures.push(error); }
      try { HttpReadabilityArticleContentExtractor.prototype.extract = savedExtract; } catch (error) { failures.push(error); }
    }
    for (const binding of provisioned) {
      try { await router.retire(binding); } catch (error) { failures.push(error); }
    }
    if (failures.length) {
      router.markCustodyUnproven();
      primaryError = new AggregateError([...(primaryError === undefined ? [] : [primaryError]), ...failures], 'Synthetic acquisition role cleanup unproven');
    }
  }
  if (primaryError !== undefined) throw primaryError;
}
