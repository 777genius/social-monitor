import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { Client } from 'pg';
import { credentials, Server, ServerCredentials, status, type sendUnaryData, type ServerUnaryCall } from '@grpc/grpc-js';
import { XCollectorServiceClient, XCollectorServiceService, type CollectDailySearchRequest,
  type CollectDailySearchResponse } from '@social-monitor/contracts/generated/grpc/x_collector/v1/x_collector';
import { GrpcXDailyCollectorClient } from '@social-monitor/ingestion/adapters/source/x-twitter-experimental-daily/grpc-x-daily-collector-client';
import { RegistrySourceFetcherAdapter } from '@social-monitor/ingestion/adapters/source/registry-source-fetcher.adapter';
import { PrismaFeedProjectionAdapter } from '@social-monitor/feed/adapters/persistence/prisma/prisma-feed-projection.adapter';
import { HackerNewsSourceProvider } from '@social-monitor/ingestion/adapters/source/hacker-news/hacker-news-source.provider';
import { HttpReadabilityArticleContentExtractor } from '@social-monitor/ingestion/adapters/enrichment/http-readability-article-content-extractor';
import { PrismaIngestionWorkerConnection } from '../../apps/ingestion-worker/src/adapters/persistence/prisma-ingestion-worker-connection';
import { executeCleanRealDayProviderAcquisition, type CleanRealDaySourceBindingTarget } from '../../scripts/lib/clean-real-day-provider-acquisition';
import type { GitHubTrendingDurableSnapshotReader } from '../../scripts/lib/github-trending-durable-snapshot-reuse';

const url = process.env.SOURCE_INDEPENDENCE_TEST_DATABASE_URL;
const root = process.env.SOURCE_INDEPENDENCE_TEST_PG_ROOT;
if (process.env.SOURCE_INDEPENDENCE_TEST_REQUIRED === '1' && (!url || !root)) {
  throw new Error('Dedicated PostgreSQL source-independence fixture is required');
}
const postgresTest = url && root ? it : it.skip;

postgresTest('isolates sources across network stalls, database locks and shared items', async () => {
  const parsed = new URL(url!);
  if (parsed.protocol !== 'postgresql:' || parsed.hostname !== '127.0.0.1' || !parsed.port ||
      ['5432', '5433'].includes(parsed.port) || parsed.password || parsed.search || parsed.hash ||
      !/^test_source_independence_[a-z0-9_]+$/.test(parsed.pathname.slice(1)) ||
      !/^\/tmp\/TEST-source-independence-pg\.[A-Za-z0-9_]+$/.test(root!)) throw new Error('Invalid private test database');
  const rootStat = lstatSync(root!), dataStat = lstatSync(`${root}/data`);
  if (!rootStat.isDirectory() || !dataStat.isDirectory() || rootStat.uid !== process.getuid?.() || (rootStat.mode & 0o077) !== 0)
    throw new Error('Private test database directory custody mismatch');
  const admin = new Client({ connectionString: url });
  await admin.connect();
  const identity = await admin.query<{ data: string; db: string }>(
    "SELECT current_setting('data_directory') AS data,current_database() AS db");
  if (realpathSync(identity.rows[0]!.data) !== realpathSync(`${root}/data`) || identity.rows[0]!.db !== parsed.pathname.slice(1))
    throw new Error('Private test database identity mismatch');
  const tenant = randomUUID(), workspace = randomUUID(), interest = randomUUID();
  const x = { provider: 'x-twitter' as const, binding: randomUUID(), policy: randomUUID() };
  const hn = { provider: 'hacker-news' as const, binding: randomUUID(), policy: randomUUID() };
  await admin.query('INSERT INTO tenants(id,slug,name,updated_at) VALUES ($1,$2,$3,now())', [tenant, `test-${tenant}`, 'Fixture']);
  await admin.query('INSERT INTO workspaces(id,tenant_id,slug,name,updated_at) VALUES ($1,$2,$3,$4,now())', [workspace, tenant, 'fixture', 'Fixture']);
  await admin.query('INSERT INTO interests(id,tenant_id,workspace_id,name,query,updated_at) VALUES ($1,$2,$3,$4,$5,now())',
    [interest, tenant, workspace, 'Fixture', 'fixture']);
  for (const source of [x, hn]) {
    const catalog = randomUUID();
    await admin.query('INSERT INTO source_catalog_entries(id,provider_key,display_name,acquisition_mode,readiness,updated_at) VALUES ($1,$2,$2,$3,$4,now())',
      [catalog, source.provider, 'fixture', 'test']);
    await admin.query('INSERT INTO capability_profiles(id,source_id,version,schema_version,config) VALUES ($1,$2,1,1,$3)', [randomUUID(), catalog, {}]);
    await admin.query('INSERT INTO source_bindings(id,tenant_id,workspace_id,interest_id,source_catalog_entry_id,capability_profile_version,status,config,updated_at) VALUES ($1,$2,$3,$4,$5,1,$6,$7,now())',
      [source.binding, tenant, workspace, interest, catalog, 'ENABLED', {}]);
    await admin.query('INSERT INTO scan_policies(id,tenant_id,workspace_id,source_binding_id,interval_seconds,freshness_seconds,retry_budget,next_run_at,updated_at) VALUES ($1,$2,$3,$4,3600,3600,0,now(),now())',
      [source.policy, tenant, workspace, source.binding]);
  }
  const extraX = Array.from({ length: 3 }, () => ({ provider: 'x-twitter' as const, binding: randomUUID(), policy: randomUUID() }));
  const xCatalog = await admin.query<{ id: string }>('SELECT source_catalog_entry_id AS id FROM source_bindings WHERE id=$1', [x.binding]);
  for (const source of extraX) {
    await admin.query('INSERT INTO source_bindings(id,tenant_id,workspace_id,interest_id,source_catalog_entry_id,capability_profile_version,status,config,updated_at) VALUES ($1,$2,$3,$4,$5,1,$6,$7,now())',
      [source.binding, tenant, workspace, interest, xCatalog.rows[0]!.id, 'ENABLED', {}]);
    await admin.query('INSERT INTO scan_policies(id,tenant_id,workspace_id,source_binding_id,interval_seconds,freshness_seconds,retry_budget,next_run_at,updated_at) VALUES ($1,$2,$3,$4,3600,3600,0,now(),now())',
      [source.policy, tenant, workspace, source.binding]);
  }
  // Mirror the production session-user/OID writer fence and workspace RLS
  // in this disposable cluster; other grants do not model production ACLs.
  await admin.query(`CREATE ROLE social_monitor_collection_v2 LOGIN NOSUPERUSER NOBYPASSRLS;
    GRANT USAGE ON SCHEMA public TO social_monitor_collection_v2;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO social_monitor_collection_v2;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO social_monitor_collection_v2;
    CREATE FUNCTION social_monitor_fixture_source_guard() RETURNS trigger LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
    BEGIN
      IF TG_NARGS <> 1 OR TG_ARGV[0] !~ '^[1-9][0-9]{0,9}$'
        OR SESSION_USER <> 'social_monitor_collection_v2'
        OR SESSION_USER::pg_catalog.regrole::pg_catalog.oid <> TG_ARGV[0]::pg_catalog.oid THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'fixture source writer excluded';
      END IF;
      IF TG_LEVEL = 'STATEMENT' THEN RETURN NULL; END IF;
      IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
      RETURN NEW;
    END $$;`);
  const fixtureRole = await admin.query<{ oid: string }>("SELECT oid::text FROM pg_roles WHERE rolname='social_monitor_collection_v2'");
  const roleOid = fixtureRole.rows[0]!.oid;
  if (!/^[1-9][0-9]{0,9}$/.test(roleOid)) throw new Error('Invalid fixture role identity');
  for (const table of ['source_bindings', 'source_items', 'feed_items']) {
    await admin.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY; ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
      CREATE POLICY fixture_workspace ON ${table} USING (
        tenant_id = NULLIF(current_setting('social_monitor.tenant_id', true), '')::uuid AND
        workspace_id = NULLIF(current_setting('social_monitor.workspace_id', true), '')::uuid)
      WITH CHECK (tenant_id = NULLIF(current_setting('social_monitor.tenant_id', true), '')::uuid AND
        workspace_id = NULLIF(current_setting('social_monitor.workspace_id', true), '')::uuid);`);
  }
  for (const table of ['source_items', 'feed_items']) {
    await admin.query(`CREATE TRIGGER fixture_source_rows BEFORE INSERT OR UPDATE OR DELETE ON ${table}
      FOR EACH ROW EXECUTE FUNCTION social_monitor_fixture_source_guard('${roleOid}');
      CREATE TRIGGER fixture_source_truncate BEFORE TRUNCATE ON ${table}
      FOR EACH STATEMENT EXECUTE FUNCTION social_monitor_fixture_source_guard('${roleOid}');
      ALTER TABLE ${table} ENABLE ALWAYS TRIGGER fixture_source_rows;
      ALTER TABLE ${table} ENABLE ALWAYS TRIGGER fixture_source_truncate;`);
  }
  const server = new Server();
  let requests = 0, cancelled = 0, denyX = false;
  server.addService(XCollectorServiceService, { collectDailySearch(call: ServerUnaryCall<CollectDailySearchRequest, CollectDailySearchResponse>,
    callback: sendUnaryData<CollectDailySearchResponse>) {
    requests++;
    if (denyX) { callback({ code: status.PERMISSION_DENIED, message: 'Synthetic X denial' }); return; }
    call.on('cancelled', () => { cancelled++; });
  } });
  const port = await new Promise<number>((resolve, reject) => server.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(),
    (error, value) => error ? reject(error) : resolve(value)));
  const old = { enabled: process.env.X_COLLECTOR_ENABLED, address: process.env.X_COLLECTOR_GRPC_ADDRESS,
    timeout: process.env.X_COLLECTOR_GRPC_TIMEOUT_MS };
  process.env.X_COLLECTOR_ENABLED = '1'; process.env.X_COLLECTOR_GRPC_ADDRESS = `127.0.0.1:${port}`;
  process.env.X_COLLECTOR_GRPC_TIMEOUT_MS = '10000';
  const clients: XCollectorServiceClient[] = [];
  let suppressGrpcCallback = false;
  let lateCallback: ((error: Error | null, response?: unknown) => void) | undefined;
  let suppressedCancels = 0;
  jest.spyOn(GrpcXDailyCollectorClient, 'connect').mockImplementation(({ address, clock, options }) => {
    if (suppressGrpcCallback) return new GrpcXDailyCollectorClient({ collectDailySearch: (
      _request: unknown, _metadata: unknown, _options: unknown,
      callback: (error: Error | null, response?: unknown) => void,
    ) => { lateCallback = callback; return { cancel: () => { suppressedCancels++; } }; } } as never, clock, options);
    const raw = new XCollectorServiceClient(address, credentials.createInsecure()); clients.push(raw);
    return new GrpcXDailyCollectorClient(raw, clock, options);
  });
  jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected fixture network'));
  jest.spyOn(HttpReadabilityArticleContentExtractor.prototype, 'extract').mockRejectedValue(new Error('No fixture article HTTP'));
  const now = new Date(), day = now.toISOString().slice(0, 10);
  const hnSpy = jest.spyOn(HackerNewsSourceProvider.prototype, 'scan').mockResolvedValue({ items: [{ externalId: 'synthetic-hn',
    canonicalUrl: 'https://example.test/synthetic-hn', title: 'Synthetic', body: 'Synthetic', publishedAt: now }],
    nextCursor: 'synthetic-hn-next', warnings: [] });
  const fixtureWorkerUrl = new URL(url!); fixtureWorkerUrl.username = 'social_monitor_collection_v2';
  const connection = await PrismaIngestionWorkerConnection.createForProcess(fixtureWorkerUrl.toString(), 'daily-runner');
  const target = (source: typeof x | typeof hn): CleanRealDaySourceBindingTarget => ({ tenantId: tenant, workspaceId: workspace,
    interestId: interest, interestQuery: 'fixture', sourceBindingId: source.binding, scanPolicyId: source.policy,
    providerKey: source.provider, config: { mode: 'search', limit: 1 }, sourceQuery: { mode: 'search', query: 'fixture' } });
  const end = new Date(`${day}T00:00:00.000Z`); end.setUTCDate(end.getUTCDate() + 1);
  let pending: ReturnType<typeof executeCleanRealDayProviderAcquisition> | undefined;
  let shutdown = false;
  try {
    pending = executeCleanRealDayProviderAcquisition({ targets: [target(x), ...extraX.map(target), target(hn)], connection,
      durableSnapshotReader: {} as GitHubTrendingDurableSnapshotReader, requestedUtcDay: day,
      targetWindowEndedAt: end, runStartedAt: now, waitForXReadiness: false, sourceFetchDeadlineMs: 6000 });
    void pending.catch(() => undefined);
    const deadline = Date.now() + 3500;
    let persisted = false;
    while (Date.now() < deadline) {
      const rows = await admin.query<{ source: boolean; feed: boolean; cursor: boolean }>(
        'SELECT EXISTS(SELECT 1 FROM source_items WHERE source_binding_id=$1) AS source, '
        + 'EXISTS(SELECT 1 FROM feed_items WHERE source_binding_id=$1) AS feed, '
        + 'EXISTS(SELECT 1 FROM cursor_checkpoints WHERE source_binding_id=$1) AS cursor', [hn.binding]);
      if (rows.rows[0]?.source && rows.rows[0]?.feed && rows.rows[0]?.cursor && requests > 0) { persisted = true; break; }
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
    const requestsWhileHeld = requests, cancellationsWhileHeld = cancelled;
    const scans = await pending;
    const cancellationDeadline = Date.now() + 1000;
    while (cancelled === 0 && Date.now() < cancellationDeadline) await new Promise<void>((resolve) => setTimeout(resolve, 25));
    expect(cancelled).toBeGreaterThan(0);
    // An explicit X authentication denial must not prevent a fresh HN item
    // and cursor from being persisted by the same scheduled collection.
    denyX = true;
    const deniedX = { provider: 'x-twitter' as const, binding: randomUUID(), policy: randomUUID() };
    const healthyHn = { provider: 'hacker-news' as const, binding: randomUUID(), policy: randomUUID() };
    for (const [fresh, original] of [[deniedX, x], [healthyHn, hn]] as const) {
      const sourceCatalog = await admin.query<{ id: string }>('SELECT source_catalog_entry_id AS id FROM source_bindings WHERE id=$1', [original.binding]);
      await admin.query('INSERT INTO source_bindings(id,tenant_id,workspace_id,interest_id,source_catalog_entry_id,capability_profile_version,status,config,updated_at) VALUES ($1,$2,$3,$4,$5,1,$6,$7,now())',
        [fresh.binding, tenant, workspace, interest, sourceCatalog.rows[0]!.id, 'ENABLED', {}]);
      await admin.query('INSERT INTO scan_policies(id,tenant_id,workspace_id,source_binding_id,interval_seconds,freshness_seconds,retry_budget,next_run_at,updated_at) VALUES ($1,$2,$3,$4,3600,3600,0,now(),now())',
        [fresh.policy, tenant, workspace, fresh.binding]);
    }
    hnSpy.mockResolvedValue({ items: [{ externalId: 'synthetic-hn-after-denial',
      canonicalUrl: 'https://example.test/synthetic-hn-after-denial', title: 'Synthetic', body: 'Synthetic', publishedAt: now }],
    nextCursor: 'synthetic-hn-after-denial', warnings: [] });
    const denied = await executeCleanRealDayProviderAcquisition({ targets: [target(deniedX), target(healthyHn)], connection,
      durableSnapshotReader: {} as GitHubTrendingDurableSnapshotReader, requestedUtcDay: day,
      targetWindowEndedAt: end, runStartedAt: new Date(), waitForXReadiness: false });
    expect(denied.find((scan) => scan.providerKey === 'x-twitter')).toMatchObject({ status: 'failed',
      observability: { failureKind: 'auth_failed' } });
    expect(denied.find((scan) => scan.providerKey === 'hacker-news')?.status).toBe('succeeded');
    const afterDenial = await admin.query<{ source: boolean; feed: boolean; cursor: boolean; x_cursor: boolean }>(
      "SELECT EXISTS(SELECT 1 FROM source_items WHERE source_binding_id=$1 AND provider_item_id='synthetic-hn-after-denial') AS source, "
      + "EXISTS(SELECT 1 FROM feed_items WHERE source_binding_id=$1 AND canonical_url='https://example.test/synthetic-hn-after-denial') AS feed, "
      + 'EXISTS(SELECT 1 FROM cursor_checkpoints WHERE source_binding_id=$1) AS cursor, '
      + 'EXISTS(SELECT 1 FROM cursor_checkpoints WHERE source_binding_id=$2) AS x_cursor', [healthyHn.binding, deniedX.binding]);
    expect(afterDenial.rows[0]).toEqual({ source: true, feed: true, cursor: true, x_cursor: false });
    // This is a second acquisition after the denial settled, not proof that a
    // non-cooperative hung writer or the host scheduler can be isolated.
    hnSpy.mockResolvedValue({ items: [{ externalId: 'synthetic-hn-next-run',
      canonicalUrl: 'https://example.test/synthetic-hn-next-run', title: 'Synthetic', body: 'Synthetic', publishedAt: now }],
    nextCursor: 'synthetic-hn-next-run-cursor', warnings: [] });
    const nextRun = await executeCleanRealDayProviderAcquisition({ targets: [target(deniedX), target(healthyHn)], connection,
      durableSnapshotReader: {} as GitHubTrendingDurableSnapshotReader, requestedUtcDay: day,
      targetWindowEndedAt: end, runStartedAt: new Date(), waitForXReadiness: false });
    expect(nextRun.find((scan) => scan.providerKey === 'x-twitter')).toMatchObject({ status: 'failed',
      observability: { failureKind: 'auth_failed' } });
    expect(nextRun.find((scan) => scan.providerKey === 'hacker-news')?.status).toBe('succeeded');
    const nextEvidence = await admin.query<{ source: boolean; feed: boolean; cursor: boolean }>(
      "SELECT EXISTS(SELECT 1 FROM source_items WHERE source_binding_id=$1 AND provider_item_id='synthetic-hn-next-run') AS source, "
      + "EXISTS(SELECT 1 FROM feed_items WHERE source_binding_id=$1 AND canonical_url='https://example.test/synthetic-hn-next-run') AS feed, "
      + "EXISTS(SELECT 1 FROM cursor_checkpoints WHERE source_binding_id=$1 AND cursor_payload->>'cursor'='synthetic-hn-next-run-cursor') AS cursor",
      [healthyHn.binding]);
    expect(nextEvidence.rows[0]).toEqual({ source: true, feed: true, cursor: true });
    hnSpy.mockResolvedValue({ items: [{ externalId: 'synthetic-hn', canonicalUrl: 'https://example.test/synthetic-hn',
      title: 'Synthetic', body: 'Synthetic', publishedAt: now }], nextCursor: 'synthetic-hn-next', warnings: [] });
    // A unary client that never calls back after cancel must not keep this scan
    // open. A late response must not produce parent-side source/feed/cursor writes.
    suppressGrpcCallback = true;
    hnSpy.mockResolvedValue({ items: [{ externalId: 'synthetic-hn-after-suppressed-callback',
      canonicalUrl: 'https://example.test/synthetic-hn-after-suppressed-callback', title: 'Synthetic', body: 'Synthetic', publishedAt: now }],
    nextCursor: 'synthetic-hn-after-suppressed-callback', warnings: [] });
    const suppressed = await executeCleanRealDayProviderAcquisition({ targets: [target(deniedX), target(healthyHn)], connection,
      durableSnapshotReader: {} as GitHubTrendingDurableSnapshotReader, requestedUtcDay: day,
      targetWindowEndedAt: end, runStartedAt: new Date(), waitForXReadiness: false, sourceFetchDeadlineMs: 100 });
    expect(suppressed.find((scan) => scan.providerKey === 'x-twitter')).toMatchObject({ status: 'failed',
      observability: { failureKind: 'unavailable' } });
    expect(suppressed.find((scan) => scan.providerKey === 'hacker-news')?.status).toBe('succeeded');
    expect(suppressedCancels).toBeGreaterThan(0);
    expect(lateCallback).toBeDefined();
    lateCallback!(null, { invalid: true });
    const afterSuppressed = await admin.query<{ source: boolean; feed: boolean; cursor: boolean; x_source: boolean; x_feed: boolean; x_cursor: boolean }>(
      "SELECT EXISTS(SELECT 1 FROM source_items WHERE source_binding_id=$1 AND provider_item_id='synthetic-hn-after-suppressed-callback') AS source, "
      + "EXISTS(SELECT 1 FROM feed_items WHERE source_binding_id=$1 AND canonical_url='https://example.test/synthetic-hn-after-suppressed-callback') AS feed, "
      + "EXISTS(SELECT 1 FROM cursor_checkpoints WHERE source_binding_id=$1 AND cursor_payload->>'cursor'='synthetic-hn-after-suppressed-callback') AS cursor, "
      + 'EXISTS(SELECT 1 FROM source_items WHERE source_binding_id=$2) AS x_source, '
      + 'EXISTS(SELECT 1 FROM feed_items WHERE source_binding_id=$2) AS x_feed, '
      + 'EXISTS(SELECT 1 FROM cursor_checkpoints WHERE source_binding_id=$2) AS x_cursor', [healthyHn.binding, deniedX.binding]);
    expect(afterSuppressed.rows[0]).toEqual({ source: true, feed: true, cursor: true, x_source: false, x_feed: false, x_cursor: false });
    suppressGrpcCallback = false;
    hnSpy.mockResolvedValue({ items: [{ externalId: 'synthetic-hn', canonicalUrl: 'https://example.test/synthetic-hn',
      title: 'Synthetic', body: 'Synthetic', publishedAt: now }], nextCursor: 'synthetic-hn-next', warnings: [] });
    for (const client of clients) client.close();
    server.forceShutdown(); shutdown = true;
    const after = await admin.query<{ source: boolean; feed: boolean; cursor: boolean }>(
      'SELECT EXISTS(SELECT 1 FROM source_items WHERE source_binding_id=$1) AS source, '
      + 'EXISTS(SELECT 1 FROM feed_items WHERE source_binding_id=$1) AS feed, '
      + 'EXISTS(SELECT 1 FROM cursor_checkpoints WHERE source_binding_id=$1) AS cursor', [hn.binding]);
    expect(scans.filter((scan) => scan.providerKey === 'x-twitter').map((scan) => scan.status))
      .toEqual(['failed', 'failed', 'failed', 'failed']);
    expect(scans.find((scan) => scan.providerKey === 'hacker-news')?.status).toBe('succeeded');
    expect(after.rows[0]).toEqual({ source: true, feed: true, cursor: true });
    await expect(admin.query("UPDATE source_items SET title=title WHERE source_binding_id=$1", [hn.binding]))
      .rejects.toMatchObject({ code: '42501' });
    const scopedReader = new Client({ connectionString: fixtureWorkerUrl.toString() });
    await scopedReader.connect();
    try {
      await scopedReader.query('BEGIN');
      await scopedReader.query("SELECT set_config('social_monitor.tenant_id',$1,true), set_config('social_monitor.workspace_id',$2,true)",
        [tenant, randomUUID()]);
      const outside = await scopedReader.query<{ count: number }>('SELECT count(*)::int AS count FROM source_items');
      expect(outside.rows[0]?.count).toBe(0);
      await scopedReader.query("SELECT set_config('social_monitor.workspace_id',$1,true)", [workspace]);
      const inside = await scopedReader.query<{ count: number }>('SELECT count(*)::int AS count FROM source_items');
      expect(inside.rows[0]?.count).toBeGreaterThan(0);
      await scopedReader.query('ROLLBACK');
    } finally { await scopedReader.end(); }
    expect(requestsWhileHeld).toBeGreaterThan(0);
    expect(cancellationsWhileHeld).toBe(0);
    expect(persisted).toBe(true);

    // Hold an existing feed row for one binding while another binding runs.
    // The fixture checks both the PostgreSQL waiter and the other source's
    // durable source/feed/cursor rows before releasing that lock.
    const reddit = { provider: 'reddit' as const, binding: randomUUID(), policy: randomUUID() };
    const catalog = randomUUID();
    await admin.query('INSERT INTO source_catalog_entries(id,provider_key,display_name,acquisition_mode,readiness,updated_at) VALUES ($1,$2,$2,$3,$4,now())',
      [catalog, reddit.provider, 'fixture', 'test']);
    await admin.query('INSERT INTO capability_profiles(id,source_id,version,schema_version,config) VALUES ($1,$2,1,1,$3)', [randomUUID(), catalog, {}]);
    await admin.query('INSERT INTO source_bindings(id,tenant_id,workspace_id,interest_id,source_catalog_entry_id,capability_profile_version,status,config,updated_at) VALUES ($1,$2,$3,$4,$5,1,$6,$7,now())',
      [reddit.binding, tenant, workspace, interest, catalog, 'ENABLED', {}]);
    await admin.query('INSERT INTO scan_policies(id,tenant_id,workspace_id,source_binding_id,interval_seconds,freshness_seconds,retry_budget,next_run_at,updated_at) VALUES ($1,$2,$3,$4,3600,3600,0,now(),now())',
      [reddit.policy, tenant, workspace, reddit.binding]);
    const blocker = new Client({ connectionString: url });
    await blocker.connect();
    let second: ReturnType<typeof executeCleanRealDayProviderAcquisition> | undefined;
    const registrySpy = jest.spyOn(RegistrySourceFetcherAdapter.prototype, 'fetch');
    try {
      await blocker.query('BEGIN');
      const locked = await blocker.query('SELECT id FROM feed_items WHERE source_binding_id=$1 FOR UPDATE', [hn.binding]);
      expect(locked.rowCount).toBe(1);
      registrySpy.mockImplementation(async (command) => {
        const isHn = command.sourceBindingId === hn.binding;
        if (!isHn && command.sourceBindingId !== reddit.binding) throw new Error('Unexpected source');
        return { items: [{ externalId: isHn ? 'synthetic-hn' : 'synthetic-reddit',
          canonicalUrl: isHn ? 'https://example.test/synthetic-hn' : 'https://example.test/synthetic-reddit',
          title: isHn ? 'Changed HN' : 'Synthetic Reddit', body: 'Synthetic', publishedAt: now }],
          nextCursor: isHn ? 'synthetic-hn-next-2' : 'synthetic-reddit-next', warnings: [] };
      });
      const redditTarget: CleanRealDaySourceBindingTarget = { ...target(hn), providerKey: reddit.provider,
        sourceBindingId: reddit.binding, scanPolicyId: reddit.policy };
      second = executeCleanRealDayProviderAcquisition({ targets: [target(hn), redditTarget], connection,
        durableSnapshotReader: {} as GitHubTrendingDurableSnapshotReader, requestedUtcDay: day,
        targetWindowEndedAt: end, runStartedAt: new Date(), waitForXReadiness: false });
      void second.catch(() => undefined);
      const until = Date.now() + 3000;
      let independentProgressWhileBlocked = false, observedBlockedWriter = false;
      while (Date.now() < until) {
        const probe = await admin.query<{ source: boolean; feed: boolean; cursor: boolean; waiting: boolean }>(
          'SELECT EXISTS(SELECT 1 FROM source_items WHERE source_binding_id=$1) AS source, '
          + 'EXISTS(SELECT 1 FROM feed_items WHERE source_binding_id=$1) AS feed, '
          + 'EXISTS(SELECT 1 FROM cursor_checkpoints WHERE source_binding_id=$1) AS cursor, '
          + "EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE '%feed_items%') AS waiting", [reddit.binding]);
        const row = probe.rows[0];
        observedBlockedWriter ||= !!row?.waiting;
        independentProgressWhileBlocked = !!(row?.waiting && row.source && row.feed && row.cursor);
        if (independentProgressWhileBlocked) break;
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
      }
      expect(observedBlockedWriter).toBe(true);
      expect(independentProgressWhileBlocked).toBe(true);
    } finally {
      await blocker.query('ROLLBACK'); await blocker.end();
      if (second) await second.catch(() => undefined);
      registrySpy.mockRestore();
    }
    // A provider that resolves after its deadline must never resume ingestion.
    let releaseLate!: (value: Response) => void;
    let observedLateStart!: () => void;
    let httpSignal: AbortSignal | undefined;
    const lateStarted = new Promise<void>((resolve) => { observedLateStart = resolve; });
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const address = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (!address.startsWith('https://oauth.reddit.com/search?')) throw new Error('Unexpected fixture HTTP');
      httpSignal = init?.signal ?? undefined;
      observedLateStart();
      return new Promise<Response>((resolve, reject) => {
        releaseLate = resolve;
        httpSignal?.addEventListener('abort', () => reject(new Error('Synthetic cancellation')), { once: true });
      });
    });
    const deadlineTarget = { ...redditTargetForDeadline(reddit, target(hn)),
      config: { mode: 'search', limit: 1, accessToken: 'fixture' } };
    const lateRun = executeCleanRealDayProviderAcquisition({ targets: [deadlineTarget], connection,
      durableSnapshotReader: {} as GitHubTrendingDurableSnapshotReader, requestedUtcDay: day,
      targetWindowEndedAt: end, runStartedAt: new Date(), waitForXReadiness: false, sourceFetchDeadlineMs: 100 });
    await Promise.race([lateStarted, lateRun.then(() => { throw new Error('Reddit fetch did not start'); })]);
    const lateResult = await lateRun;
    expect(lateResult[0]).toMatchObject({ status: 'failed', attemptCount: 1,
      observability: { failureKind: 'unavailable' } });
    expect(httpSignal?.aborted).toBe(true);
    releaseLate(new Response(JSON.stringify({ data: { children: [{ data: { id: 'synthetic-too-late',
      title: 'Synthetic', created_utc: Math.floor(now.getTime() / 1000) } }] } }), { status: 200 }));
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    const afterDeadline = await admin.query<{ source: boolean; cursor: boolean }>(
      "SELECT EXISTS(SELECT 1 FROM source_items WHERE source_binding_id=$1 AND provider_item_id='synthetic-too-late') AS source, "
      + "EXISTS(SELECT 1 FROM cursor_checkpoints WHERE source_binding_id=$1 AND cursor_payload->>'cursor'='must-not-commit') AS cursor", [reddit.binding]);
    expect(afterDeadline.rows[0]).toEqual({ source: false, cursor: false });

    hnSpy.mockRestore();
    let releaseHn!: (value: Response) => void;
    let markHnStarted!: () => void;
    let markHnAborted!: () => void;
    let hnSignal: AbortSignal | undefined;
    const hnStarted = new Promise<void>((resolve) => { markHnStarted = resolve; });
    const hnAborted = new Promise<void>((resolve) => { markHnAborted = resolve; });
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const address = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (!address.startsWith('https://hn.algolia.com/api/v1/search_by_date?')) throw new Error('Unexpected fixture HTTP');
      hnSignal = init?.signal ?? undefined;
      markHnStarted();
      return new Promise<Response>((resolve) => {
        releaseHn = resolve;
        hnSignal?.addEventListener('abort', markHnAborted, { once: true });
      });
    });
    const hnRun = executeCleanRealDayProviderAcquisition({ targets: [target(hn)], connection,
      durableSnapshotReader: {} as GitHubTrendingDurableSnapshotReader, requestedUtcDay: day,
      targetWindowEndedAt: end, runStartedAt: new Date(), waitForXReadiness: false, sourceFetchDeadlineMs: 100 });
    let hnSettled = false;
    void hnRun.then(() => { hnSettled = true; }, () => { hnSettled = true; });
    await Promise.race([hnStarted, hnRun.then(() => { throw new Error('HN fetch did not start'); })]);
    await hnAborted;
    expect(hnSignal?.aborted).toBe(true);
    expect(hnSettled).toBe(false);
    releaseHn(new Response(JSON.stringify({ hits: [{ objectID: '99999999', title: 'Synthetic',
      created_at_i: Math.floor(now.getTime() / 1000) }] }), { status: 200 }));
    const hnResult = await hnRun;
    expect(hnResult[0]).toMatchObject({ status: 'failed', attemptCount: 1,
      observability: { failureKind: 'unavailable' } });
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    const afterHnDeadline = await admin.query<{ source: boolean; cursor: boolean }>(
      "SELECT EXISTS(SELECT 1 FROM source_items WHERE source_binding_id=$1 AND provider_item_id='hacker-news:99999999') AS source, "
      + "EXISTS(SELECT 1 FROM cursor_checkpoints WHERE source_binding_id=$1 AND cursor_payload->>'cursor'='must-not-commit') AS cursor", [hn.binding]);
    expect(afterHnDeadline.rows[0]).toEqual({ source: false, cursor: false });

    // Different providers can discover the same canonical article concurrently.
    // Feed deduplication must retain both raw source items and both cursors.
    let arrivals = 0, releaseRacingFetches!: () => void;
    const bothFetching = new Promise<void>((resolve) => { releaseRacingFetches = resolve; });
    const raceSpy = jest.spyOn(RegistrySourceFetcherAdapter.prototype, 'fetch').mockImplementation(async (command) => {
      arrivals++;
      if (arrivals === 2) releaseRacingFetches();
      await bothFetching;
      const isHn = command.sourceBindingId === hn.binding;
      if (!isHn && command.sourceBindingId !== reddit.binding) throw new Error('Unexpected race source');
      return { items: [{ externalId: isHn ? 'race-hn' : 'race-reddit',
        canonicalUrl: 'https://example.test/shared-canonical', title: isHn ? 'HN title' : 'Reddit title',
        body: 'Synthetic', publishedAt: now }], nextCursor: isHn ? 'race-hn-cursor' : 'race-reddit-cursor', warnings: [] };
    });
    try {
      const racingScans = await executeCleanRealDayProviderAcquisition({ targets: [target(hn), redditTargetForDeadline(reddit, target(hn))], connection,
        durableSnapshotReader: {} as GitHubTrendingDurableSnapshotReader, requestedUtcDay: day,
        targetWindowEndedAt: end, runStartedAt: new Date(), waitForXReadiness: false });
      expect(racingScans.map((scan) => scan.status)).toEqual(['succeeded', 'succeeded']);
      const raceRows = await admin.query<{ source_count: number; feed_count: number; consistent: boolean; cursors: number }>(
        "SELECT (SELECT count(*)::int FROM source_items WHERE tenant_id=$1 AND provider_item_id IN ('race-hn','race-reddit')) AS source_count, "
        + "(SELECT count(*)::int FROM feed_items WHERE tenant_id=$1 AND canonical_url='https://example.test/shared-canonical') AS feed_count, "
        + "NOT EXISTS(SELECT 1 FROM feed_items f JOIN source_items s ON s.id=f.source_item_id WHERE f.tenant_id=$1 "
        + "AND f.canonical_url='https://example.test/shared-canonical' AND (f.source_binding_id<>s.source_binding_id OR f.provider_key<>s.provider_key)) AS consistent, "
        + "(SELECT count(*)::int FROM cursor_checkpoints WHERE tenant_id=$1 AND cursor_payload->>'cursor' IN ('race-hn-cursor','race-reddit-cursor')) AS cursors", [tenant]);
      expect(raceRows.rows[0]).toEqual({ source_count: 2, feed_count: 1, consistent: true, cursors: 2 });
    } finally { raceSpy.mockRestore(); }

    // Two bindings can observe the same provider item. Hold the older
    // projection until the newer binding has completed its own projection.
    const hn2 = { binding: randomUUID(), policy: randomUUID() };
    const sameCatalog = await admin.query<{ id: string }>('SELECT source_catalog_entry_id AS id FROM source_bindings WHERE id=$1', [hn.binding]);
    await admin.query('INSERT INTO source_bindings(id,tenant_id,workspace_id,interest_id,source_catalog_entry_id,capability_profile_version,status,config,updated_at) VALUES ($1,$2,$3,$4,$5,1,$6,$7,now())',
      [hn2.binding, tenant, workspace, interest, sameCatalog.rows[0]!.id, 'ENABLED', {}]);
    await admin.query('INSERT INTO scan_policies(id,tenant_id,workspace_id,source_binding_id,interval_seconds,freshness_seconds,retry_budget,next_run_at,updated_at) VALUES ($1,$2,$3,$4,3600,3600,0,now(),now())',
      [hn2.policy, tenant, workspace, hn2.binding]);
    let markHeld!: () => void, markOtherProjected!: () => void, releaseProjection!: () => void;
    const heldProjection = new Promise<void>((resolve) => { markHeld = resolve; });
    const otherProjected = new Promise<void>((resolve) => { markOtherProjected = resolve; });
    const projectionRelease = new Promise<void>((resolve) => { releaseProjection = resolve; });
    const sharedFetch = jest.spyOn(RegistrySourceFetcherAdapter.prototype, 'fetch').mockImplementation(async (command) => {
      if (command.sourceBindingId === hn2.binding) await heldProjection;
      return { items: [{ externalId: 'shared-hn-id', canonicalUrl: 'https://example.test/shared-hn',
        title: 'Synthetic shared post', body: 'Synthetic', publishedAt: now }],
      nextCursor: command.sourceBindingId === hn.binding ? 'shared-hn-first' : 'shared-hn-second', warnings: [],
      telemetry: { targetItemCount: 1, collectedItemCount: 1, acceptedItemCount: 1, outsideWindowItemCount: 0, pageCount: 1,
        paginationDuplicateItemCount: 0, paginationStopReason: 'target_items', rateLimitEventCount: 0, newestAcceptedPublishedAt: end } };
    });
    const originalProject = PrismaFeedProjectionAdapter.prototype.project;
    const projectionSpy = jest.spyOn(PrismaFeedProjectionAdapter.prototype, 'project').mockImplementation(async function (this: PrismaFeedProjectionAdapter, command) {
      if (command.sourceBindingId === hn.binding) { markHeld(); await projectionRelease; }
      const projected = await originalProject.call(this, command);
      if (command.sourceBindingId === hn2.binding) markOtherProjected();
      return projected;
    });
    let sharedRun: ReturnType<typeof executeCleanRealDayProviderAcquisition> | undefined;
    let sharedTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      sharedRun = executeCleanRealDayProviderAcquisition({ targets: [target(hn), { ...target(hn), sourceBindingId: hn2.binding,
        scanPolicyId: hn2.policy }], connection, durableSnapshotReader: {} as GitHubTrendingDurableSnapshotReader,
        requestedUtcDay: day, targetWindowEndedAt: end, runStartedAt: new Date(), waitForXReadiness: false });
      await Promise.race([otherProjected, sharedRun.then(() => { throw new Error('Second projection did not complete'); }),
        new Promise<never>((_resolve, reject) => { sharedTimer = setTimeout(() => reject(new Error('Shared item projection timed out')), 5000); })]);
      const beforeRelease = await admin.query<{ source_binding: string; feed_binding: string }>(
        "SELECT s.source_binding_id::text AS source_binding, f.source_binding_id::text AS feed_binding "
        + "FROM source_items s JOIN feed_items f ON f.source_item_id=s.id WHERE s.tenant_id=$1 AND s.provider_item_id='shared-hn-id'", [tenant]);
      expect(beforeRelease.rows).toEqual([{ source_binding: hn2.binding, feed_binding: hn2.binding }]);
      releaseProjection();
      const sharedResults = await sharedRun;
      expect(sharedResults.map((scan) => scan.status)).toEqual(['succeeded', 'succeeded']);
      expect(sharedResults.map((scan) => scan.attemptCount)).toEqual([2, 1]);
      const sharedRows = await admin.query<{ consistent: boolean; source_count: number; cursors: number; source_binding: string; feed_binding: string }>(
        "SELECT NOT EXISTS(SELECT 1 FROM feed_items f JOIN source_items s ON s.id=f.source_item_id WHERE f.tenant_id=$1 "
        + "AND s.provider_item_id='shared-hn-id' AND (f.source_binding_id<>s.source_binding_id OR f.provider_key<>s.provider_key)) AS consistent, "
        + "(SELECT count(*)::int FROM source_items WHERE tenant_id=$1 AND provider_item_id='shared-hn-id') AS source_count, "
        + "(SELECT count(*)::int FROM cursor_checkpoints WHERE tenant_id=$1 AND cursor_payload->>'cursor' IN ('shared-hn-first','shared-hn-second')) AS cursors, "
        + "(SELECT source_binding_id::text FROM source_items WHERE tenant_id=$1 AND provider_item_id='shared-hn-id') AS source_binding, "
        + "(SELECT f.source_binding_id::text FROM feed_items f JOIN source_items s ON s.id=f.source_item_id WHERE s.tenant_id=$1 AND s.provider_item_id='shared-hn-id') AS feed_binding", [tenant]);
      expect(sharedRows.rows[0]).toEqual({ consistent: true, source_count: 1, cursors: 2,
        source_binding: hn.binding, feed_binding: hn.binding });
    } finally {
      if (sharedTimer !== undefined) clearTimeout(sharedTimer);
      releaseProjection();
      if (sharedRun) await sharedRun.catch(() => undefined);
      sharedFetch.mockRestore(); projectionSpy.mockRestore();
    }
    // Two blocked writes from one provider must not exhaust the database
    // pool and prevent a different provider from completing its own scan.
    for (const lockTable of ['feed_items', 'source_items', 'cursor_checkpoints'] as const) {
    const blockers = new Client({ connectionString: url }); await blockers.connect();
    let releaseReddit!: () => void;
    const redditMayFetch = new Promise<void>((resolve) => { releaseReddit = resolve; });
    const lockSpy = jest.spyOn(RegistrySourceFetcherAdapter.prototype, 'fetch').mockImplementation(async (command) => {
      if (command.sourceBindingId === reddit.binding) await redditMayFetch;
      const isFirst = command.sourceBindingId === hn.binding, isSecond = command.sourceBindingId === hn2.binding;
      return { items: [{ externalId: isFirst ? 'synthetic-hn' : isSecond ? 'shared-hn-id' : 'synthetic-reddit',
        canonicalUrl: isFirst ? 'https://example.test/synthetic-hn' : isSecond ? 'https://example.test/shared-hn' : 'https://example.test/synthetic-reddit',
        title: 'Synthetic pool isolation update', body: 'Synthetic', publishedAt: now }], warnings: [],
        nextCursor: isFirst ? `pool-${lockTable}-hn-first` : isSecond ? `pool-${lockTable}-hn-second` : `pool-${lockTable}-reddit`,
        telemetry: { targetItemCount: 1, collectedItemCount: 1, acceptedItemCount: 1, outsideWindowItemCount: 0,
          pageCount: 1, paginationDuplicateItemCount: 0, paginationStopReason: 'target_items', rateLimitEventCount: 0,
          newestAcceptedPublishedAt: end } };
    });
    let poolRun: ReturnType<typeof executeCleanRealDayProviderAcquisition> | undefined;
    let healthyWhileLocked = false, blockedWriters = 0, blockedCursors = -1;
    try {
      await blockers.query('BEGIN');
      const locks = lockTable === 'cursor_checkpoints'
        ? await blockers.query('SELECT id FROM cursor_checkpoints WHERE tenant_id=$1 AND source_binding_id IN ($2,$3) FOR UPDATE', [tenant, hn.binding, hn2.binding])
        : await blockers.query(`SELECT id FROM ${lockTable} WHERE tenant_id=$1 AND canonical_url IN ('https://example.test/synthetic-hn','https://example.test/shared-hn') FOR UPDATE`, [tenant]);
      expect(locks.rowCount).toBe(2);
      poolRun = executeCleanRealDayProviderAcquisition({ targets: [target(hn), { ...target(hn), sourceBindingId: hn2.binding,
        scanPolicyId: hn2.policy }, redditTargetForDeadline(reddit, target(hn))], connection,
        durableSnapshotReader: {} as GitHubTrendingDurableSnapshotReader, requestedUtcDay: day,
        targetWindowEndedAt: end, runStartedAt: new Date(), waitForXReadiness: false });
      const waitUntil = Date.now() + 4000;
      while (Date.now() < waitUntil) {
        const active = await admin.query<{ count: number }>("SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE $1", [`%${lockTable}%`]);
        blockedWriters = active.rows[0]!.count;
        if (blockedWriters >= 2) break;
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
      }
      releaseReddit();
      const progressUntil = Date.now() + 5000;
      while (Date.now() < progressUntil) {
        const result = await admin.query<{ completed: boolean }>("SELECT EXISTS(SELECT 1 FROM cursor_checkpoints WHERE tenant_id=$1 AND cursor_payload->>'cursor'=$2) AS completed", [tenant, `pool-${lockTable}-reddit`]);
        if (result.rows[0]!.completed) { healthyWhileLocked = true; break; }
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
      }
      const retained = await admin.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM cursor_checkpoints WHERE tenant_id=$1 AND cursor_payload->>'cursor' IN ($2,$3)", [tenant, `pool-${lockTable}-hn-first`, `pool-${lockTable}-hn-second`]);
      blockedCursors = retained.rows[0]!.count;
    } finally {
      releaseReddit(); await blockers.query('ROLLBACK'); await blockers.end();
      if (poolRun) await poolRun.catch(() => undefined);
      lockSpy.mockRestore();
    }
    expect(blockedWriters).toBe(2);
    expect(healthyWhileLocked).toBe(true);
    expect(blockedCursors).toBe(0);
    }

    // The newer binding may persist its source item before its feed write.
    // The older binding must fail rather than advance its cursor in that gap.
    let holdFirst!: () => void, holdSecond!: () => void, releaseFirst!: () => void, releaseSecond!: () => void;
    let failedStale!: () => void;
    const firstHeld = new Promise<void>((resolve) => { holdFirst = resolve; });
    const secondHeld = new Promise<void>((resolve) => { holdSecond = resolve; });
    const firstRelease = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const secondRelease = new Promise<void>((resolve) => { releaseSecond = resolve; });
    const staleFailed = new Promise<void>((resolve) => { failedStale = resolve; });
    const gapFetch = jest.spyOn(RegistrySourceFetcherAdapter.prototype, 'fetch').mockImplementation(async (command) => {
      if (command.sourceBindingId === hn2.binding) await firstHeld;
      return { items: [{ externalId: 'shared-hn-gap', canonicalUrl: 'https://example.test/shared-hn-gap',
        title: 'Synthetic gap post', body: 'Synthetic', publishedAt: now }],
      nextCursor: command.sourceBindingId === hn.binding ? 'gap-first' : 'gap-second', warnings: [],
      telemetry: { targetItemCount: 1, collectedItemCount: 1, acceptedItemCount: 1, outsideWindowItemCount: 0, pageCount: 1,
        paginationDuplicateItemCount: 0, paginationStopReason: 'target_items', rateLimitEventCount: 0, newestAcceptedPublishedAt: end } };
    });
    let firstCall = true, secondCall = true;
    const gapProject = jest.spyOn(PrismaFeedProjectionAdapter.prototype, 'project').mockImplementation(async function (this: PrismaFeedProjectionAdapter, command) {
      if (command.sourceBindingId === hn.binding && firstCall) {
        firstCall = false; holdFirst(); await firstRelease;
        try { return await originalProject.call(this, command); }
        catch (error) { failedStale(); throw error; }
      }
      if (command.sourceBindingId === hn2.binding && secondCall) {
        secondCall = false; holdSecond(); await secondRelease;
      }
      return originalProject.call(this, command);
    });
    let gapRun: ReturnType<typeof executeCleanRealDayProviderAcquisition> | undefined;
    let gapTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      gapRun = executeCleanRealDayProviderAcquisition({ targets: [target(hn), { ...target(hn), sourceBindingId: hn2.binding,
        scanPolicyId: hn2.policy }], connection, durableSnapshotReader: {} as GitHubTrendingDurableSnapshotReader,
        requestedUtcDay: day, targetWindowEndedAt: end, runStartedAt: new Date(), waitForXReadiness: false });
      await Promise.race([secondHeld, gapRun.then(() => { throw new Error('Newer projection was not held'); }),
        new Promise<never>((_resolve, reject) => { gapTimer = setTimeout(() => reject(new Error('Gap fixture timed out')), 5000); })]);
      releaseFirst();
      await Promise.race([staleFailed, gapRun.then(() => { throw new Error('Stale projection did not fail'); }),
        new Promise<never>((_resolve, reject) => { setTimeout(() => reject(new Error('Stale projection timed out')), 5000).unref(); })]);
      const premature = await admin.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM cursor_checkpoints WHERE tenant_id=$1 AND cursor_payload->>'cursor'='gap-first'", [tenant]);
      expect(premature.rows[0]?.count).toBe(0);
      releaseSecond();
      await gapRun;
      const gapRows = await admin.query<{ consistent: boolean; feed_count: number }>(
        "SELECT NOT EXISTS(SELECT 1 FROM feed_items f JOIN source_items s ON s.id=f.source_item_id WHERE f.tenant_id=$1 "
        + "AND s.provider_item_id='shared-hn-gap' AND f.source_binding_id<>s.source_binding_id) AS consistent, "
        + "(SELECT count(*)::int FROM feed_items WHERE tenant_id=$1 AND canonical_url='https://example.test/shared-hn-gap') AS feed_count", [tenant]);
      expect(gapRows.rows[0]).toEqual({ consistent: true, feed_count: 1 });
    } finally {
      if (gapTimer !== undefined) clearTimeout(gapTimer);
      releaseFirst(); releaseSecond();
      if (gapRun) await gapRun.catch(() => undefined);
      gapFetch.mockRestore(); gapProject.mockRestore();
    }
    // A shared provider item may belong to two interests. The global source
    // owner is not a reason to suppress a separate interest's feed projection.
    const otherInterest = randomUUID(), hnOther = { binding: randomUUID(), policy: randomUUID() };
    await admin.query('INSERT INTO interests(id,tenant_id,workspace_id,name,query,updated_at) VALUES ($1,$2,$3,$4,$5,now())',
      [otherInterest, tenant, workspace, 'Other fixture', 'other']);
    await admin.query('INSERT INTO source_bindings(id,tenant_id,workspace_id,interest_id,source_catalog_entry_id,capability_profile_version,status,config,updated_at) VALUES ($1,$2,$3,$4,$5,1,$6,$7,now())',
      [hnOther.binding, tenant, workspace, otherInterest, sameCatalog.rows[0]!.id, 'ENABLED', {}]);
    await admin.query('INSERT INTO scan_policies(id,tenant_id,workspace_id,source_binding_id,interval_seconds,freshness_seconds,retry_budget,next_run_at,updated_at) VALUES ($1,$2,$3,$4,3600,3600,0,now(),now())',
      [hnOther.policy, tenant, workspace, hnOther.binding]);
    let holdOriginal!: () => void, releaseOriginal!: () => void, otherFinished!: () => void;
    const originalHeld = new Promise<void>((resolve) => { holdOriginal = resolve; });
    const originalRelease = new Promise<void>((resolve) => { releaseOriginal = resolve; });
    const otherInterestProjected = new Promise<void>((resolve) => { otherFinished = resolve; });
    const interestFetch = jest.spyOn(RegistrySourceFetcherAdapter.prototype, 'fetch').mockImplementation(async (command) => {
      if (command.sourceBindingId === hnOther.binding) await originalHeld;
      return { items: [{ externalId: 'shared-hn-interests', canonicalUrl: 'https://example.test/shared-hn-interests',
        title: 'Synthetic interests', body: 'Synthetic', publishedAt: now }], warnings: [],
      nextCursor: command.sourceBindingId === hn.binding ? 'interest-first' : 'interest-second',
      telemetry: { targetItemCount: 1, collectedItemCount: 1, acceptedItemCount: 1, outsideWindowItemCount: 0, pageCount: 1,
        paginationDuplicateItemCount: 0, paginationStopReason: 'target_items', rateLimitEventCount: 0, newestAcceptedPublishedAt: end } };
    });
    const interestProject = jest.spyOn(PrismaFeedProjectionAdapter.prototype, 'project').mockImplementation(async function (this: PrismaFeedProjectionAdapter, command) {
      if (command.sourceBindingId === hn.binding) { holdOriginal(); await originalRelease; }
      const projected = await originalProject.call(this, command);
      if (command.sourceBindingId === hnOther.binding) otherFinished();
      return projected;
    });
    let interestRun: ReturnType<typeof executeCleanRealDayProviderAcquisition> | undefined;
    let interestTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      interestRun = executeCleanRealDayProviderAcquisition({ targets: [target(hn), { ...target(hn), interestId: otherInterest,
        sourceBindingId: hnOther.binding, scanPolicyId: hnOther.policy }], connection,
        durableSnapshotReader: {} as GitHubTrendingDurableSnapshotReader, requestedUtcDay: day,
        targetWindowEndedAt: end, runStartedAt: new Date(), waitForXReadiness: false });
      await Promise.race([otherInterestProjected, interestRun.then(() => { throw new Error('Other interest did not project'); }),
        new Promise<never>((_resolve, reject) => { interestTimer = setTimeout(() => reject(new Error('Interest fixture timed out')), 5000); })]);
      releaseOriginal();
      const interestResults = await interestRun;
      expect(interestResults.map((scan) => scan.status)).toEqual(['succeeded', 'succeeded']);
      expect(interestResults.map((scan) => scan.attemptCount)).toEqual([1, 1]);
      const feeds = await admin.query<{ interest_id: string; source_binding_id: string }>(
        "SELECT interest_id::text, source_binding_id::text FROM feed_items WHERE tenant_id=$1 AND canonical_url='https://example.test/shared-hn-interests' ORDER BY interest_id", [tenant]);
      expect(feeds.rows).toEqual(expect.arrayContaining([
        { interest_id: interest, source_binding_id: hn.binding },
        { interest_id: otherInterest, source_binding_id: hnOther.binding },
      ]));
      expect(feeds.rows).toHaveLength(2);
    } finally {
      if (interestTimer !== undefined) clearTimeout(interestTimer);
      releaseOriginal();
      if (interestRun) await interestRun.catch(() => undefined);
      interestFetch.mockRestore(); interestProject.mockRestore();
    }
  } finally {
    for (const client of clients) client.close();
    if (!shutdown) server.forceShutdown();
    if (pending) await pending.catch(() => undefined);
    await connection.close(); await admin.end();
    if (old.enabled === undefined) delete process.env.X_COLLECTOR_ENABLED; else process.env.X_COLLECTOR_ENABLED = old.enabled;
    if (old.address === undefined) delete process.env.X_COLLECTOR_GRPC_ADDRESS; else process.env.X_COLLECTOR_GRPC_ADDRESS = old.address;
    if (old.timeout === undefined) delete process.env.X_COLLECTOR_GRPC_TIMEOUT_MS; else process.env.X_COLLECTOR_GRPC_TIMEOUT_MS = old.timeout;
    jest.restoreAllMocks();
  }
}, 75_000);

function redditTargetForDeadline(
  source: { binding: string; policy: string }, original: CleanRealDaySourceBindingTarget,
): CleanRealDaySourceBindingTarget {
  return { ...original, providerKey: 'reddit', sourceBindingId: source.binding, scanPolicyId: source.policy };
}
