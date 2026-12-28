import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { Client } from 'pg';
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

/** Private full-schema fixture: cursor uses scoped logins, other Prisma writes use the caller's admin connection. */
export async function checkFeedLockTimeoutPostgresAcquisition(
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
    throw new Error('Invalid private feed-lock fixture');
  }
  const stat = lstatSync(root), data = lstatSync(`${root}/data`);
  if (!stat.isDirectory() || !data.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error('Private feed-lock directory custody mismatch');
  }
  const adminIdentity = await admin.query<{ data: string; database: string; host: string; port: number; superuser: boolean }>(
    "SELECT current_setting('data_directory') AS data,current_database() AS database,inet_server_addr()::text AS host,inet_server_port() AS port, " +
    '(SELECT rolsuper FROM pg_roles WHERE rolname=session_user) AS superuser');
  const identity = adminIdentity.rows[0];
  if (!identity || realpathSync(identity.data) !== realpathSync(`${root}/data`) || identity.database !== url.pathname.slice(1) ||
      !['127.0.0.1', '127.0.0.1/32'].includes(identity.host) || identity.port !== Number(url.port) || !identity.superuser) {
    throw new Error('Private feed-lock admin identity mismatch');
  }
  const runtime = await runWithTenantDatabaseAccess({ tenantId: tenantId(fixture.tenant), workspaceId: workspaceId(fixture.workspace) },
    () => connection.$queryRaw<readonly { data: string; database: string; host: string; port: number }[]>`
      SELECT current_setting('data_directory') AS data,current_database() AS database,
        inet_server_addr()::text AS host,inet_server_port() AS port`);
  if (runtime.length !== 1 || realpathSync(runtime[0]!.data) !== realpathSync(`${root}/data`) ||
      runtime[0]!.database !== identity.database || runtime[0]!.host !== identity.host || runtime[0]!.port !== identity.port) {
    throw new Error('Private feed-lock Prisma identity mismatch');
  }
  const interest = await admin.query('SELECT 1 FROM interests WHERE id=$1 AND tenant_id=$2 AND workspace_id=$3',
    [fixture.interest, fixture.tenant, fixture.workspace]);
  if (interest.rowCount !== 1) throw new Error('Synthetic feed-lock interest unavailable');
  const b = { provider: 'reddit' as const, binding: randomUUID(), policy: randomUUID() };
  const c = { provider: 'hacker-news' as const, binding: randomUUID(), policy: randomUUID() };
  const aBinding = randomUUID(), aItem = randomUUID(), aFeed = randomUUID();
  const sharedUrl = `https://example.test/feed-lock-${randomUUID()}`;
  const independentUrl = `https://example.test/feed-independent-${randomUUID()}`;
  const locker = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 5_000, statement_timeout: 20_000 });
  const provisioned: string[] = [], errors55: unknown[] = [];
  let lockerAttempted = false, lockerTransaction = false, observerStop = false, blockerSeen = false;
  let observer: Promise<void> | undefined;
  let pending: ReturnType<typeof executeCleanRealDayProviderAcquisition> | undefined;
  let primaryError: unknown;
  let timer: NodeJS.Timeout | undefined;
  const savedFetch = globalThis.fetch, savedAdapterFetch = RegistrySourceFetcherAdapter.prototype.fetch;
  const savedExtract = HttpReadabilityArticleContentExtractor.prototype.extract;
  const network = jest.fn().mockRejectedValue(new Error('Unexpected synthetic network'));
  let changedMocks = false;
  try {
    let aCatalog = '';
    for (const source of [b, c]) {
      let result = await admin.query<{ id: string }>('SELECT id::text FROM source_catalog_entries WHERE provider_key=$1', [source.provider]);
      if (result.rowCount === 0) {
        const id = randomUUID();
        await admin.query('INSERT INTO source_catalog_entries(id,provider_key,display_name,acquisition_mode,readiness,updated_at) VALUES ($1,$2,$2,$3,$4,now())',
          [id, source.provider, 'fixture', 'test']);
        result = await admin.query<{ id: string }>('SELECT id::text FROM source_catalog_entries WHERE id=$1', [id]);
      }
      if (result.rows.length !== 1) throw new Error('Synthetic feed-lock catalog unavailable');
      const catalog = result.rows[0]!.id;
      if (source === b) aCatalog = catalog;
      const profile = await admin.query('SELECT id FROM capability_profiles WHERE source_id=$1 AND version=1', [catalog]);
      if (profile.rowCount === 0) await admin.query('INSERT INTO capability_profiles(id,source_id,version,schema_version,config) VALUES ($1,$2,1,1,$3)', [randomUUID(), catalog, {}]);
      else if (profile.rowCount !== 1) throw new Error('Synthetic feed-lock profile ambiguous');
      await admin.query('INSERT INTO source_bindings(id,tenant_id,workspace_id,interest_id,source_catalog_entry_id,capability_profile_version,status,config,updated_at) VALUES ($1,$2,$3,$4,$5,1,$6,$7,now())',
        [source.binding, fixture.tenant, fixture.workspace, fixture.interest, catalog, 'ENABLED', {}]);
      await admin.query('INSERT INTO scan_policies(id,tenant_id,workspace_id,source_binding_id,interval_seconds,freshness_seconds,retry_budget,next_run_at,updated_at) VALUES ($1,$2,$3,$4,3600,3600,0,now(),now())',
        [source.policy, fixture.tenant, fixture.workspace, source.binding]);
      await router.provision(source.binding, source.provider);
      provisioned.push(source.binding);
    }
    await admin.query('INSERT INTO source_bindings(id,tenant_id,workspace_id,interest_id,source_catalog_entry_id,capability_profile_version,status,config,updated_at) VALUES ($1,$2,$3,$4,$5,1,$6,$7,now())',
      [aBinding, fixture.tenant, fixture.workspace, fixture.interest, aCatalog, 'ENABLED', {}]);
    await admin.query('INSERT INTO source_items(id,tenant_id,workspace_id,source_binding_id,provider_key,provider_item_id,canonical_url,title,body,published_at,content_hash,observed_at,metadata) '
      + "VALUES ($1,$2,$3,$4,'reddit',$5,$6,'Synthetic A','Synthetic',now(),'synthetic',now(),'{}')",
    [aItem, fixture.tenant, fixture.workspace, aBinding, `synthetic-a-${aItem}`, sharedUrl]);
    await admin.query('INSERT INTO feed_items(id,tenant_id,workspace_id,interest_id,source_item_id,source_binding_id,provider_key,dedupe_key,canonical_url,title,body_preview,published_at,observed_at,updated_at) '
      + "VALUES ($1,$2,$3,$4,$5,$6,'reddit',$7,$7,'Synthetic A','Synthetic',now(),now(),now())",
    [aFeed, fixture.tenant, fixture.workspace, fixture.interest, aItem, aBinding, sharedUrl]);
    lockerAttempted = true;
    await locker.connect();
    const lockerIdentity = await locker.query<{ data: string; database: string; host: string; port: number; pid: number }>(
      "SELECT current_setting('data_directory') AS data,current_database() AS database,inet_server_addr()::text AS host,inet_server_port() AS port,pg_backend_pid() AS pid");
    const lockInfo = lockerIdentity.rows[0];
    if (!lockInfo || realpathSync(lockInfo.data) !== realpathSync(`${root}/data`) || lockInfo.database !== identity.database ||
        lockInfo.host !== identity.host || lockInfo.port !== identity.port) throw new Error('Private feed-lock connection identity mismatch');
    await locker.query('BEGIN'); lockerTransaction = true;
    const locked = await locker.query('UPDATE feed_items SET title=title WHERE id=$1 RETURNING id', [aFeed]);
    if (locked.rowCount !== 1) throw new Error('Synthetic feed-lock row unavailable');

    // Use the real Prisma client and transaction guard. The wrapper only records
    // structured SQLSTATEs; it never changes errors, commits or SQL operations.
    const observedConnection = Object.create(connection) as PrismaIngestionWorkerConnection;
    const observedTransaction: PrismaIngestionWorkerConnection['$transaction'] = async (operation, options) => {
      try { return await connection.$transaction(operation, options); }
      catch (error) { if (hasSqlState(error, '55P03')) errors55.push(error); throw error; }
    };
    Object.defineProperty(observedConnection, '$transaction', { value: observedTransaction });
    changedMocks = true;
    globalThis.fetch = network as typeof fetch;
    RegistrySourceFetcherAdapter.prototype.fetch = async (command) => {
      const isB = command.sourceBindingId === b.binding;
      if (!isB && command.sourceBindingId !== c.binding) throw new Error('Unexpected synthetic feed-lock source');
      return { items: [{ externalId: `synthetic-feed-lock-${command.sourceBindingId}`,
        canonicalUrl: isB ? sharedUrl : independentUrl, title: 'Synthetic', body: 'Synthetic', publishedAt: new Date() }],
      nextCursor: isB ? 'synthetic-feed-lock-b' : 'synthetic-feed-lock-c', warnings: [] };
    };
    HttpReadabilityArticleContentExtractor.prototype.extract = jest.fn().mockRejectedValue(new Error('No synthetic HTTP'));
    const clock = new SystemClock(), ids = new CryptoIdGenerator();
    const reporter = new ProductionCollectionScanJobReporter(new PrismaScanJobRepository(observedConnection), ids, clock);
    const target = (source: typeof b | typeof c): CleanRealDaySourceBindingTarget => ({
      tenantId: fixture.tenant, workspaceId: fixture.workspace, interestId: fixture.interest, interestQuery: 'synthetic',
      sourceBindingId: source.binding, scanPolicyId: source.policy, providerKey: source.provider,
      config: { mode: 'search', limit: 1 }, sourceQuery: { mode: 'search', query: 'synthetic' },
    });
    const now = new Date(), day = now.toISOString().slice(0, 10);
    const nextDay = new Date(`${day}T00:00:00.000Z`); nextDay.setUTCDate(nextDay.getUTCDate() + 1);
    const observerDeadline = Date.now() + 10_000;
    observer = (async () => {
      while (!observerStop && Date.now() < observerDeadline) {
        const waiting = await admin.query<{ waiting: boolean }>(
          "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND state='active' " +
          "AND wait_event_type='Lock' AND $1=ANY(pg_blocking_pids(pid)) AND query ILIKE '%feed_items%') AS waiting", [lockInfo.pid]);
        if (waiting.rows[0]?.waiting) { blockerSeen = true; return; }
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
      }
    })();
    void observer.catch(() => undefined);
    pending = executeCleanRealDayProviderAcquisition({ targets: [target(b), target(c)], connection: observedConnection,
      durableSnapshotReader: {} as GitHubTrendingDurableSnapshotReader, requestedUtcDay: day,
      targetWindowEndedAt: nextDay, runStartedAt: now, waitForXReadiness: false, parallelInitialSources: true,
      scanExecution: { scanCursors: router, reporter, scanJobIdForAttempt: (scope) => reporter.beginAttempt(scope),
        correlationId: 'synthetic-feed-lock-correlation', causationId: 'synthetic-feed-lock-request' } });
    const done = pending.then((value) => ({ value }), (error: unknown) => ({ error }));
    const outcome = await Promise.race([done, new Promise<{ timeout: true }>((resolve) => {
      timer = setTimeout(() => resolve({ timeout: true }), 15_000);
    })]);
    if ('timeout' in outcome) throw new Error('Synthetic feed-lock acquisition timed out');
    if ('error' in outcome) throw outcome.error;
    observerStop = true;
    await observer;
    if (!blockerSeen || errors55.length === 0) throw new Error('Synthetic feed-lock SQLSTATE or blocker not observed');
    if (outcome.value.find((entry) => entry.providerKey === b.provider)?.status !== 'failed' ||
        outcome.value.find((entry) => entry.providerKey === c.provider)?.status !== 'succeeded') {
      throw new Error('Synthetic feed-lock outcomes mismatch');
    }
    const rows = await admin.query<{ b_source: boolean; b_feed: boolean; b_cursor: boolean; b_admission: boolean; b_lease: boolean;
      c_source: boolean; c_feed: boolean; c_cursor: boolean; c_admission: boolean; c_lease: boolean }>(
      'SELECT EXISTS(SELECT 1 FROM source_items WHERE tenant_id=$1 AND workspace_id=$2 AND source_binding_id=$3) AS b_source, '
      + 'EXISTS(SELECT 1 FROM feed_items WHERE tenant_id=$1 AND workspace_id=$2 AND source_binding_id=$3) AS b_feed, '
      + 'EXISTS(SELECT 1 FROM cursor_checkpoints WHERE tenant_id=$1 AND workspace_id=$2 AND source_binding_id=$3) AS b_cursor, '
      + 'EXISTS(SELECT 1 FROM source_scan_admissions WHERE tenant_id=$1 AND workspace_id=$2 AND source_binding_id=$3) AS b_admission, '
      + 'EXISTS(SELECT 1 FROM scan_leases l JOIN source_scan_admissions a ON a.tenant_id=l.tenant_id AND a.workspace_id=l.workspace_id AND a.scan_job_id=l.scan_job_id WHERE a.source_binding_id=$3 AND a.tenant_id=$1 AND a.workspace_id=$2) AS b_lease, '
      + 'EXISTS(SELECT 1 FROM source_items WHERE tenant_id=$1 AND workspace_id=$2 AND source_binding_id=$4) AS c_source, '
      + 'EXISTS(SELECT 1 FROM feed_items WHERE tenant_id=$1 AND workspace_id=$2 AND source_binding_id=$4) AS c_feed, '
      + "EXISTS(SELECT 1 FROM cursor_checkpoints WHERE tenant_id=$1 AND workspace_id=$2 AND source_binding_id=$4 AND cursor_payload->>'cursor'='synthetic-feed-lock-c') AS c_cursor, "
      + 'EXISTS(SELECT 1 FROM source_scan_admissions WHERE tenant_id=$1 AND workspace_id=$2 AND source_binding_id=$4) AS c_admission, '
      + 'EXISTS(SELECT 1 FROM scan_leases l JOIN scan_attempts a ON a.tenant_id=l.tenant_id AND a.workspace_id=l.workspace_id AND a.scan_job_id=l.scan_job_id WHERE a.source_binding_id=$4 AND a.tenant_id=$1 AND a.workspace_id=$2) AS c_lease',
    [fixture.tenant, fixture.workspace, b.binding, c.binding]);
    const row = rows.rows[0];
    if (!row?.b_source || row.b_feed || row.b_cursor || !row.b_admission || !row.b_lease ||
        !row.c_source || !row.c_feed || !row.c_cursor || row.c_admission || row.c_lease) {
      throw new Error('Synthetic feed-lock persistence or admission mismatch');
    }
    if (network.mock.calls.length !== 0) throw new Error('Synthetic feed-lock attempted network access');
  } catch (error) { primaryError = error; }
  finally {
    if (timer !== undefined) clearTimeout(timer);
    observerStop = true;
    const failures: unknown[] = [];
    // Release the blocker first; never retire authority while a writer is live.
    if (lockerTransaction) try { await locker.query('ROLLBACK'); } catch (error) {
      failures.push(error);
      // If ROLLBACK failed, attempt to close its socket before awaiting writers.
      // The failure remains unproven, so roles below will not be retired.
      try { await locker.end(); lockerAttempted = false; } catch (closeError) { failures.push(closeError); }
    }
    if (pending) try { await pending; } catch (error) {
      primaryError = primaryError === undefined ? error : new AggregateError([primaryError, error], 'Synthetic feed-lock acquisition and drain failed');
    }
    if (observer) try { await observer; } catch (error) { failures.push(error); }
    if (lockerAttempted) try { await locker.end(); } catch (error) { failures.push(error); }
    if (changedMocks && network.mock.calls.length !== 0) failures.push(new Error('Synthetic feed-lock attempted network access'));
    if (changedMocks) {
      try { globalThis.fetch = savedFetch; } catch (error) { failures.push(error); }
      try { RegistrySourceFetcherAdapter.prototype.fetch = savedAdapterFetch; } catch (error) { failures.push(error); }
      try { HttpReadabilityArticleContentExtractor.prototype.extract = savedExtract; } catch (error) { failures.push(error); }
    }
    // A failed connection cleanup is not proof that the blocker or worker stopped.
    if (failures.length === 0) for (const binding of provisioned) {
      try { await router.retire(binding); } catch (error) { failures.push(error); }
    }
    if (failures.length) {
      router.markCustodyUnproven();
      primaryError = new AggregateError([...(primaryError === undefined ? [] : [primaryError]), ...failures], 'Synthetic feed-lock cleanup unproven');
    }
  }
  if (primaryError !== undefined) throw primaryError;
}

function hasSqlState(value: unknown, expected: string, depth = 0): boolean {
  if (depth > 6 || typeof value !== 'object' || value === null) return false;
  const object = value as Record<string, unknown>;
  if (['code', 'originalCode', 'sqlState', 'sqlstate'].some((key) => object[key] === expected)) return true;
  return ['cause', 'meta', 'driverAdapterError', 'originalError', 'error'].some((key) => hasSqlState(object[key], expected, depth + 1));
}
