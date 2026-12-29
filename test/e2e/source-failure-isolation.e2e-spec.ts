import { useSourceIsolationTestEnvironment, requireSourceIsolationPostgresWhenRequested } from './support/source-isolation-test-env';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { Client } from 'pg';
import { SystemClock, tenantId, workspaceId } from '@social-monitor/shared-kernel';
import { buildProviderRegistry } from '../../scripts/lib/clean-real-day-source-providers';

import { ArticleContentSourceItemEnrichmentAdapter } from '../../apps/ingestion-worker/src/article-content-enrichment.module';
import { IngestionWorkerModule } from '../../apps/ingestion-worker/src/ingestion-worker.module';
import { INGESTION_CONVERSATION_PROJECTION, INGESTION_FEED_PROJECTION, INGESTION_SCAN_CURSOR_REPOSITORY, INGESTION_SCAN_FAILURE_QUEUE, INGESTION_SCAN_LEASE, INGESTION_SOURCE_ENGAGEMENT_PROJECTION, INGESTION_WORKER_PRISMA_CLIENT } from '../../apps/ingestion-worker/src/ingestion-worker-provider-tokens';
import { InMemoryFeedItemReadRepository } from '../../libs/feed/adapters/persistence/in-memory-feed-item-read.repository';
import { InMemoryScanAttemptRepository } from '../../libs/ingestion/adapters/persistence/in-memory-scan-attempt.repository';
import { InMemoryScanCursorRepository } from '../../libs/ingestion/adapters/persistence/in-memory-scan-cursor.repository';
import { InMemorySourceItemRepository } from '../../libs/ingestion/adapters/persistence/in-memory-source-item.repository';
import { RegistrySourceFetcherAdapter } from '../../libs/ingestion/adapters/source/registry-source-fetcher.adapter';
import { ExecuteScanCommandHandler } from '../../libs/ingestion/interfaces/queue/execute-scan-command.handler';
import { SourceFetchError, noopSourceItemEnrichment, type FeedProjectionPort, type FetchSourceItemsCommand, type ScanLeasePort, type SourceFetcherPort } from '../../libs/ingestion/ports';
import { runWithTenantDatabaseAccess } from '@social-monitor/platform-persistence';
import { deterministicTestUuid } from './support/deterministic-test-uuid';
import { checkSourceAdmissionTenantRls } from './support/source-admission-rls-check';
import { checkCandidateMemoryRefreshRace } from './support/candidate-memory-refresh-race';
import { checkRetryRenewalIsolation } from './support/retry-renewal-isolation';
import { checkRetryClaimIsolation } from './support/retry-claim-isolation';
import { checkRetryFairnessIsolation } from './support/retry-fairness-isolation';
import { checkExpiredRetryLock } from './support/retry-expired-lock-isolation';
import { checkRetryPreflightIsolation } from './support/retry-preflight-isolation';
import { checkCursorAdmissionIsolation } from './support/cursor-admission-isolation';
import { checkSourceCursorGenerationAdapter } from './support/source-cursor-generation-adapter';
import { SourceCursorRoleRouter } from './support/source-cursor-role-router';
import { checkParallelSourcePostgresAcquisition } from './support/parallel-source-postgres-acquisition';
import { checkFeedLockTimeoutPostgresAcquisition } from './support/feed-lock-timeout-postgres-acquisition';
import { checkProviderInitPostgresAcquisition, syntheticHackerNewsFetch } from './support/provider-init-postgres-acquisition';
import type { PrismaIngestionWorkerConnection } from '../../apps/ingestion-worker/src/adapters/persistence/prisma-ingestion-worker-connection';
import { checkSourceAdmissionArticle } from './support/source-admission-article-isolation';
import { checkFeedAdmissionIsolation } from './support/feed-admission-isolation';
import { checkEngagementAdmissionIsolation } from './support/engagement-admission-isolation';
import { checkTrendHistoryAdmissionIsolation } from './support/trend-history-admission-isolation';
import { checkConversationAdmissionIsolation } from './support/conversation-admission-isolation';
import type { ConversationProjectionPort, ScanCursorRepositoryPort, ScanFailureQueuePort, ScanRetryQueuePort, SourceEngagementProjectionPort } from '../../libs/ingestion/ports';
import { checkScopedWorkerProcesses } from './support/source-role-worker-race';
import type { PrismaIngestionClient, PrismaSourceCandidateMemoryClient } from '../../libs/ingestion/adapters/persistence/prisma/prisma-ingestion-client';

class OneUnavailableSource implements SourceFetcherPort {
  constructor(private readonly unavailable = 'source-unavailable') {}
  async fetch(command: FetchSourceItemsCommand) {
    if (command.sourceBindingId === this.unavailable) {
      throw new SourceFetchError({ providerKey: command.providerKey, kind: 'rate_limited',
        retryable: true, message: 'synthetic provider rate limit' });
    }
    return { items: [1, 2].map((number) => ({
      externalId: `${command.sourceBindingId}-${number}`,
      canonicalUrl: `https://example.test/${command.sourceBindingId}/${number}`,
      title: `Fixture post ${number}`, body: 'Synthetic source item',
      publishedAt: new Date('2026-12-05T10:00:00.000Z'),
    })), nextCursor: 'synthetic-next-cursor', warnings: [] };
  }
}

let restoreSourceIsolationEnvironment: (() => void) | undefined;
let isolatedFetch: jest.SpiedFunction<typeof globalThis.fetch> | undefined;
beforeEach(() => {
  restoreSourceIsolationEnvironment = useSourceIsolationTestEnvironment();
  try { isolatedFetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network in synthetic test')); }
  catch (error) { restoreSourceIsolationEnvironment(); throw error; }
});
afterEach(() => {
  try { expect(isolatedFetch).not.toHaveBeenCalled(); }
  finally {
    try { isolatedFetch?.mockRestore(); } finally { restoreSourceIsolationEnvironment?.(); }
  }
});

describe('source failure isolation through the ingestion worker (e2e)', () => {
  it('uses a complete offline Hacker News fixture for the PostgreSQL acquisition scenario', async () => {
    const previousFetch = globalThis.fetch;
    const requests: string[] = [], unexpected: string[] = [];
    globalThis.fetch = syntheticHackerNewsFetch(requests, unexpected) as typeof fetch;
    try {
      const provider = await buildProviderRegistry(new SystemClock(), true).getProvider('hacker-news');
      if (!provider) throw new Error('Synthetic Hacker News provider unavailable');
      const context = { tenantId: tenantId(deterministicTestUuid('tenant-hn-fixture')),
        workspaceId: workspaceId(deterministicTestUuid('workspace-hn-fixture')),
        sourceBindingId: 'hn-binding', scanJobId: 'hn-job', correlationId: 'hn-fixture' };
      const result = await provider.scan(provider.planScan({ mode: 'listing', query: 'top' }, context), context);
      expect(result.items).toHaveLength(1);
      expect(result.items[0]).toMatchObject({ externalId: 'hn:7312345', title: 'Synthetic HN observation' });
      expect(result.nextCursor).toEqual(expect.any(String));
      expect(requests).toHaveLength(2);
      expect(unexpected).toEqual([]);
    } finally { globalThis.fetch = previousFetch; }
  });

  it('records invalid Reddit initialization and still ingests a later source', async () => {
    const previous = process.env.REDDIT_REFRESH_TOKEN_URL;
    process.env.REDDIT_REFRESH_TOKEN_URL = 'http://example.invalid/synthetic-private-path';
    let moduleRef: Awaited<ReturnType<ReturnType<typeof Test.createTestingModule>['compile']>> | undefined;
    try {
      const registry = buildProviderRegistry(new SystemClock(), true);
      const healthy = await registry.getProvider('hacker-news');
      if (healthy === null) throw new Error('Synthetic healthy provider unavailable');
      jest.spyOn(healthy, 'scan').mockResolvedValue({ items: [{ externalId: 'synthetic-hn-item',
        canonicalUrl: 'https://example.test/hn-item', title: 'Synthetic', body: 'Synthetic',
        publishedAt: new Date('2026-12-05T10:00:00.000Z') }], warnings: [], nextCursor: 'synthetic-next' });
      moduleRef = await Test.createTestingModule({ imports: [IngestionWorkerModule] })
        .overrideProvider(RegistrySourceFetcherAdapter).useValue(new RegistrySourceFetcherAdapter(registry)).compile();
      await moduleRef.init();
      const handler = moduleRef.get(ExecuteScanCommandHandler);
      const attempts = moduleRef.get(InMemoryScanAttemptRepository);
      const sourceItems = moduleRef.get(InMemorySourceItemRepository);
      const scope = { tenantId: tenantId(deterministicTestUuid('tenant-init-failure')),
        workspaceId: workspaceId(deterministicTestUuid('workspace-init-failure')) };
      const command = (binding: string, providerKey: string) => ({ commandId: binding,
        commandType: 'ingestion.scan.execute', schemaVersion: 1, correlationId: 'synthetic',
        payload: { ...scope, scanJobId: `job-${binding}`, interestId: 'interest-fixture', sourceBindingId: binding,
          scanPolicyId: `policy-${binding}`, providerKey, sourceQuery: { mode: 'search' as const, query: 'synthetic' }, retryBudget: 0 } });
      await expect(handler.handle(command('failed-reddit', 'reddit'))).rejects.toThrow('Provider initialization failed');
      await expect(handler.handle(command('healthy-hn', 'hacker-news'))).resolves.toMatchObject({ inserted: 1, projected: 1 });
      expect((await attempts.findByScanJob({ ...scope, scanJobId: 'job-failed-reddit' }))?.toSnapshot())
        .toMatchObject({ status: 'failed', terminalFailure: true });
      expect((await attempts.findByScanJob({ ...scope, scanJobId: 'job-healthy-hn' }))?.toSnapshot())
        .toMatchObject({ status: 'succeeded', inserted: 1, projected: 1 });
      expect(sourceItems.all()).toHaveLength(1);
    } finally {
      await moduleRef?.close();
      if (previous === undefined) delete process.env.REDDIT_REFRESH_TOKEN_URL;
      else process.env.REDDIT_REFRESH_TOKEN_URL = previous;
    }
  });

  it('records a failed source while another source persists and advances independently', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [IngestionWorkerModule] })
      .overrideProvider(RegistrySourceFetcherAdapter).useValue(new OneUnavailableSource()).compile();
    await moduleRef.init();
    try {
      const handler = moduleRef.get(ExecuteScanCommandHandler);
      const attempts = moduleRef.get(InMemoryScanAttemptRepository);
      const cursors = moduleRef.get(InMemoryScanCursorRepository);
      const sourceItems = moduleRef.get(InMemorySourceItemRepository);
      const feed = moduleRef.get(InMemoryFeedItemReadRepository);
      const scope = { tenantId: tenantId(deterministicTestUuid('tenant-isolation')),
        workspaceId: workspaceId(deterministicTestUuid('workspace-isolation')) };
      const command = (binding: string, job: string) => ({
        commandId: job, commandType: 'ingestion.scan.execute', schemaVersion: 1,
        correlationId: `correlation-${job}`, causationId: `request-${job}`,
        payload: { ...scope, scanJobId: job, interestId: 'interest-fixture', sourceBindingId: binding,
          scanPolicyId: `policy-${binding}`, providerKey: 'fake-source',
          sourceQuery: { mode: 'search' as const, query: 'synthetic query' }, retryBudget: 0 },
      });
      await expect(handler.handle(command('source-unavailable', 'scan-unavailable')))
        .rejects.toThrow('synthetic provider rate limit');
      await expect(handler.handle(command('source-healthy', 'scan-healthy')))
        .resolves.toMatchObject({ fetched: 2, inserted: 2, projected: 2 });

      expect((await attempts.findByScanJob({ ...scope, scanJobId: 'scan-unavailable' }))?.toSnapshot())
        .toMatchObject({ status: 'failed', terminalFailure: true });
      expect((await attempts.findByScanJob({ ...scope, scanJobId: 'scan-healthy' }))?.toSnapshot())
        .toMatchObject({ status: 'succeeded', inserted: 2, projected: 2 });
      expect(await cursors.findBySourceBinding({ ...scope, sourceBindingId: 'source-unavailable', providerKey: 'fake-source' })).toBeNull();
      expect(await cursors.findBySourceBinding({ ...scope, sourceBindingId: 'source-healthy', providerKey: 'fake-source' }))
        .toMatchObject({ cursor: 'synthetic-next-cursor' });
      expect(sourceItems.all()).toHaveLength(2);
      expect((await feed.list({ ...scope, interestId: 'interest-fixture', limit: 10 })).items).toHaveLength(2);
    } finally {
      await moduleRef.close();
    }
  });
});

requireSourceIsolationPostgresWhenRequested(process.env);
const databaseUrl = process.env.SOURCE_ISOLATION_TEST_DATABASE_URL;
const sandboxRoot = process.env.SOURCE_ISOLATION_TEST_PG_ROOT;
const postgresTest = databaseUrl && sandboxRoot ? it : it.skip;

describe('source failure isolation with disposable PostgreSQL (e2e)', () => {
  postgresTest('persists the healthy source independently in a fresh synthetic schema', async () => {
    let parsed: URL;
    try { parsed = new URL(databaseUrl!); }
    catch { throw new Error('A dedicated local source-isolation test database is required'); }
    if (parsed.protocol !== 'postgresql:' || parsed.hostname !== '127.0.0.1' ||
        !/^test_source_isolation_[a-z0-9_]+$/.test(parsed.pathname.slice(1)) ||
        !parsed.port || ['5432', '5433'].includes(parsed.port) || parsed.password ||
        parsed.search || parsed.hash || !/^\/tmp\/TEST-source-isolation-pg\.[A-Za-z0-9]+$/.test(sandboxRoot!)) {
      throw new Error('A dedicated local source-isolation test database is required');
    }
    const rootInfo = lstatSync(sandboxRoot!);
    const dataInfo = lstatSync(`${sandboxRoot}/data`);
    const privateRoot = realpathSync(sandboxRoot!);
    if (!rootInfo.isDirectory() || !dataInfo.isDirectory() || rootInfo.uid !== process.getuid?.() ||
        (rootInfo.mode & 0o077) !== 0 || !realpathSync(`${sandboxRoot}/data`).startsWith(`${privateRoot}/`)) {
      throw new Error('PostgreSQL test directory custody mismatch');
    }
    const client = new Client({ connectionString: databaseUrl });
    await client.connect();
    const savedEnvironment = { DATABASE_URL: process.env.DATABASE_URL,
      INGESTION_WORKER_PERSISTENCE: process.env.INGESTION_WORKER_PERSISTENCE,
      POSTGRES_RUNTIME_PROCESS: process.env.POSTGRES_RUNTIME_PROCESS,
      POSTGRES_RUNTIME_POOL_MIN: process.env.POSTGRES_RUNTIME_POOL_MIN,
      POSTGRES_RUNTIME_POOL_MAX: process.env.POSTGRES_RUNTIME_POOL_MAX };
    let moduleRef: Awaited<ReturnType<ReturnType<typeof Test.createTestingModule>['compile']>> | undefined;
    let cursorRouter: SourceCursorRoleRouter | undefined;
    try {
      const identity = await client.query<{ data_directory: string; db: string; version: number }>(
        "SELECT current_setting('data_directory') AS data_directory, current_database() AS db, current_setting('server_version_num')::int AS version",
      );
      if (realpathSync(identity.rows[0]!.data_directory) !== realpathSync(`${sandboxRoot}/data`) ||
          identity.rows[0]!.db !== parsed.pathname.slice(1) || identity.rows[0]!.version < 170000) {
        throw new Error('PostgreSQL test cluster identity mismatch');
      }
      const tenant = randomUUID(), workspace = randomUUID(), interest = randomUUID();
      const failedBinding = randomUUID(), healthyBinding = randomUUID();
      const failedJob = randomUUID(), healthyJob = randomUUID();
      const failedPolicy = randomUUID(), healthyPolicy = randomUUID(), catalog = randomUUID();
      const partialBinding = randomUUID(), laterBinding = randomUUID();
      const partialJob = randomUUID(), laterJob = randomUUID();
      const partialPolicy = randomUUID(), laterPolicy = randomUUID();
      const scopedA = randomUUID(), scopedB = randomUUID(), policyA = randomUUID(), policyB = randomUUID();
      const rlsBinding = randomUUID(), rlsPolicy = randomUUID();
      const cursorBinding = randomUUID(), cursorPolicy = randomUUID();
      const adapterA = randomUUID(), adapterB = randomUUID(), adapterPolicyA = randomUUID(), adapterPolicyB = randomUUID();
      await client.query('INSERT INTO tenants(id,slug,name,updated_at) VALUES ($1,$2,$3,now())', [tenant, `test-${tenant}`, 'Synthetic tenant']);
      await client.query('INSERT INTO workspaces(id,tenant_id,slug,name,updated_at) VALUES ($1,$2,$3,$4,now())', [workspace, tenant, 'test-workspace', 'Synthetic workspace']);
      await client.query('INSERT INTO interests(id,tenant_id,workspace_id,name,query,updated_at) VALUES ($1,$2,$3,$4,$5,now())',
        [interest, tenant, workspace, 'Synthetic interest', 'synthetic query']);
      await client.query('INSERT INTO source_catalog_entries(id,provider_key,display_name,acquisition_mode,readiness,updated_at) VALUES ($1,$2,$3,$4,$5,now())',
        [catalog, 'fake-source', 'Synthetic source', 'fixture', 'test']);
      await client.query('INSERT INTO capability_profiles(id,source_id,version,schema_version,config) VALUES ($1,$2,1,1,$3)',
        [randomUUID(), catalog, {}]);
      for (const [binding, policy] of [[failedBinding, failedPolicy], [healthyBinding, healthyPolicy],
        [partialBinding, partialPolicy], [laterBinding, laterPolicy], [scopedA, policyA], [scopedB, policyB], [rlsBinding, rlsPolicy], [cursorBinding, cursorPolicy],
        [adapterA, adapterPolicyA], [adapterB, adapterPolicyB]]) {
        await client.query('INSERT INTO source_bindings(id,tenant_id,workspace_id,interest_id,source_catalog_entry_id,capability_profile_version,status,config,updated_at) VALUES ($1,$2,$3,$4,$5,1,$6,$7,now())',
          [binding, tenant, workspace, interest, catalog, 'ENABLED', {}]);
        await client.query('INSERT INTO scan_policies(id,tenant_id,workspace_id,source_binding_id,interval_seconds,freshness_seconds,retry_budget,next_run_at,updated_at) VALUES ($1,$2,$3,$4,3600,3600,0,now(),now())',
          [policy, tenant, workspace, binding]);
      }
      await checkSourceCursorGenerationAdapter(client, databaseUrl!, { tenant, workspace,
        a: { binding: adapterA, policy: adapterPolicyA }, b: { binding: adapterB, policy: adapterPolicyB } });
      cursorRouter = new SourceCursorRoleRouter(client, databaseUrl!, tenant, workspace);
      for (const binding of [failedBinding, healthyBinding, partialBinding, laterBinding, cursorBinding]) {
        await cursorRouter.provision(binding, 'fake-source');
      }
      process.env.DATABASE_URL = databaseUrl!;
      process.env.INGESTION_WORKER_PERSISTENCE = 'prisma';
      process.env.POSTGRES_RUNTIME_PROCESS = 'ingestion-worker';
      process.env.POSTGRES_RUNTIME_POOL_MIN = '0';
      process.env.POSTGRES_RUNTIME_POOL_MAX = '2';
      moduleRef = await Test.createTestingModule({ imports: [IngestionWorkerModule] })
        .overrideProvider(RegistrySourceFetcherAdapter).useValue(new OneUnavailableSource(failedBinding))
        .overrideProvider(INGESTION_SCAN_CURSOR_REPOSITORY).useValue(cursorRouter)
        .overrideProvider(ArticleContentSourceItemEnrichmentAdapter).useValue(noopSourceItemEnrichment).compile();
      await moduleRef.init();
      const handler = moduleRef.get(ExecuteScanCommandHandler);
      const command = (binding: string, job: string, policy: string, providerKey = 'fake-source') => ({
        commandId: job, commandType: 'ingestion.scan.execute', schemaVersion: 1,
        correlationId: `correlation-${job}`, causationId: `request-${job}`,
        payload: { tenantId: tenant, workspaceId: workspace, scanJobId: job, interestId: interest,
          sourceBindingId: binding, scanPolicyId: policy, providerKey,
          sourceQuery: { mode: 'search' as const, query: 'synthetic query' }, retryBudget: 0 },
      });
      console.info('Synthetic PostgreSQL isolation: failed and healthy scans');
      await expect(handler.handle(command(failedBinding, failedJob, failedPolicy))).rejects.toThrow('synthetic provider rate limit');
      const retained = await client.query('SELECT source_binding_id FROM source_scan_admissions WHERE tenant_id=$1 AND source_binding_id=$2',
        [tenant, failedBinding]);
      expect(retained.rows).toEqual([{ source_binding_id: failedBinding }]);
      // Expiry is not evidence that a possibly writing worker has stopped.
      await client.query("UPDATE scan_leases SET expires_at=now()-interval '1 hour' WHERE tenant_id=$1 AND scan_job_id=$2",
        [tenant, failedJob]);
      await expect(handler.handle(command(healthyBinding, healthyJob, healthyPolicy))).resolves.toMatchObject({ fetched: 2, inserted: 2, projected: 2 });
      const released = await client.query('SELECT source_binding_id FROM source_scan_admissions WHERE tenant_id=$1 AND source_binding_id=$2',
        [tenant, healthyBinding]);
      expect(released.rows).toEqual([]);
      // A conflict on the job lease must roll back the just-created source admission.
      const conflictJob = randomUUID();
      await client.query('INSERT INTO scan_leases(id,tenant_id,workspace_id,scan_job_id,worker_id,fencing_token,leased_at,expires_at) '
        + "VALUES ($1,$2,$3,$4,'synthetic','synthetic',now(),now()+interval '1 hour')",
      [randomUUID(), tenant, workspace, conflictJob]);
      await expect(handler.handle(command(healthyBinding, conflictJob, healthyPolicy))).rejects.toThrow('Scan job is already leased');
      const rolledBackAdmission = await client.query('SELECT source_binding_id FROM source_scan_admissions WHERE tenant_id=$1 AND source_binding_id=$2',
        [tenant, healthyBinding]);
      expect(rolledBackAdmission.rows).toEqual([]);
      const attempts = await client.query('SELECT scan_job_id,status FROM scan_attempts WHERE tenant_id=$1 ORDER BY scan_job_id', [tenant]);
      expect(attempts.rows).toEqual(expect.arrayContaining([
        expect.objectContaining({ scan_job_id: failedJob, status: 'FAILED' }),
        expect.objectContaining({ scan_job_id: healthyJob, status: 'SUCCEEDED' }),
      ]));
      const cursors = await client.query('SELECT source_binding_id FROM cursor_checkpoints WHERE tenant_id=$1', [tenant]);
      expect(cursors.rows).toEqual([{ source_binding_id: healthyBinding }]);
      const counts = await client.query('SELECT (SELECT count(*)::int FROM source_items WHERE tenant_id=$1) AS source, (SELECT count(*)::int FROM feed_items WHERE tenant_id=$1) AS feed', [tenant]);
      expect(counts.rows).toEqual([{ source: 2, feed: 2 }]);

      // Force a failure after source-item writes but before feed projection;
      // the following source must still persist and advance its own cursor.
      const projection = moduleRef.get<FeedProjectionPort>(INGESTION_FEED_PROJECTION);
      const project = projection.project.bind(projection);
      jest.spyOn(projection, 'project').mockImplementation(async (input) => {
        if (input.sourceBindingId === partialBinding) throw new Error('synthetic projection failure');
        return project(input);
      });
      await expect(handler.handle(command(partialBinding, partialJob, partialPolicy)))
        .rejects.toThrow('synthetic projection failure');
      const partialGuard = await client.query('SELECT source_binding_id FROM source_scan_admissions WHERE tenant_id=$1 AND source_binding_id=$2',
        [tenant, partialBinding]);
      expect(partialGuard.rows).toEqual([{ source_binding_id: partialBinding }]);
      await expect(handler.handle(command(laterBinding, laterJob, laterPolicy)))
        .resolves.toMatchObject({ fetched: 2, inserted: 2, projected: 2 });
      const partialAttempt = await client.query('SELECT status FROM scan_attempts WHERE scan_job_id=$1', [partialJob]);
      expect(partialAttempt.rows).toEqual([{ status: 'FAILED' }]);
      const effects = await client.query(
        'SELECT source_binding_id,count(*)::int AS n FROM source_items WHERE tenant_id=$1 GROUP BY source_binding_id', [tenant]);
      expect(effects.rows).toEqual(expect.arrayContaining([
        { source_binding_id: partialBinding, n: 2 }, { source_binding_id: laterBinding, n: 2 },
      ]));
      const projected = await client.query(
        'SELECT source_binding_id,count(*)::int AS n FROM feed_items WHERE tenant_id=$1 GROUP BY source_binding_id', [tenant]);
      expect(projected.rows).toEqual(expect.arrayContaining([{ source_binding_id: laterBinding, n: 2 }]));
      expect(projected.rows).not.toEqual(expect.arrayContaining([expect.objectContaining({ source_binding_id: partialBinding })]));
      const finalCursors = await client.query('SELECT source_binding_id FROM cursor_checkpoints WHERE tenant_id=$1', [tenant]);
      expect(finalCursors.rows).toEqual(expect.arrayContaining([
        { source_binding_id: healthyBinding }, { source_binding_id: laterBinding },
      ]));
      expect(finalCursors.rows).not.toEqual(expect.arrayContaining([{ source_binding_id: partialBinding }]));

      console.info('Synthetic PostgreSQL isolation: cursor race');
      // Known regression: two jobs for one binding acquire distinct job leases
      // and can finish in reverse order. Both read the same prior checkpoint.
      const oldJob = randomUUID(), newJob = randomUUID(), retryJob = randomUUID(), independentJob = randomUUID();
      let releaseOld!: () => void;
      let markOldStarted!: () => void;
      let markNewStarted!: () => void;
      let oldReleased = false, newStartedWhileHeld = false;
      const oldStarted = new Promise<void>((resolve) => { markOldStarted = resolve; });
      const newStarted = new Promise<void>((resolve) => { markNewStarted = resolve; });
      const holdOld = new Promise<void>((resolve) => { releaseOld = resolve; });
      const registry = moduleRef.get<SourceFetcherPort>(RegistrySourceFetcherAdapter);
      jest.spyOn(registry, 'fetch').mockImplementation(async (input) => {
        if (input.scanJobId === oldJob) {
          markOldStarted();
          await holdOld;
          return { items: [], warnings: [], nextCursor: 'race-old-cursor' };
        }
        if (input.scanJobId === newJob) {
          newStartedWhileHeld = !oldReleased;
          markNewStarted();
        }
        return { items: [], warnings: [], nextCursor: input.scanJobId === newJob || input.scanJobId === retryJob
          ? 'race-new-cursor' : 'independent-cursor' };
      });
      const older = handler.handle(command(laterBinding, oldJob, laterPolicy)).then(
        () => ({ status: 'succeeded' as const }), (error: unknown) => ({ status: 'rejected' as const, error }),
      );
      let newer: Promise<{ status: 'succeeded' } | { status: 'rejected'; error: unknown }> | undefined;
      try {
        const oldStart = await Promise.race([oldStarted.then(() => 'started' as const), older]);
        if (oldStart !== 'started') {
          throw new Error('Synthetic old scan settled before reaching the fetcher',
            { cause: oldStart.status === 'rejected' ? oldStart.error : undefined });
        }
        await handler.handle(command(healthyBinding, independentJob, healthyPolicy));
        newer = handler.handle(command(laterBinding, newJob, laterPolicy)).then(
          () => ({ status: 'succeeded' as const }), (error: unknown) => ({ status: 'rejected' as const, error }),
        );
        const overlap = await Promise.race([
          newStarted.then(() => 'started' as const), newer.then(() => 'settled' as const),
          new Promise<'waiting'>((resolve) => setTimeout(() => resolve('waiting'), 500)),
        ]);
        // Never wait for the second scan while deliberately holding the first:
        // a broken fence may have admitted it and then blocked on its writes.
        oldReleased = true;
        releaseOld();
        expect((await older).status).toBe('succeeded');
        const newerResult = await newer;
        expect(overlap).not.toBe('started');
        expect(newStartedWhileHeld).toBe(false);
        if (newerResult.status === 'rejected') {
          expect(newerResult.error).toMatchObject({ message: 'Scan job is already leased' });
          await handler.handle(command(laterBinding, retryJob, laterPolicy));
        }
      } finally {
        oldReleased = true;
        releaseOld();
        await older;
        if (newer !== undefined) await newer;
      }
      const raceCursors = await client.query(
        'SELECT source_binding_id,cursor_payload FROM cursor_checkpoints WHERE tenant_id=$1 AND source_binding_id IN ($2,$3)',
        [tenant, laterBinding, healthyBinding],
      );
      expect(raceCursors.rows).toEqual(expect.arrayContaining([
        { source_binding_id: healthyBinding, cursor_payload: expect.objectContaining({ cursor: 'independent-cursor' }) },
        { source_binding_id: laterBinding, cursor_payload: expect.objectContaining({ cursor: 'race-new-cursor' }) },
      ]));
      console.info('Synthetic PostgreSQL isolation: provider cursors');
      // A legacy cursor has no trustworthy provider identity. It remains
      // untouched while two provider-specific cursors are independently used.
      const legacyId = randomUUID();
      await client.query('INSERT INTO cursor_checkpoints(id,tenant_id,workspace_id,source_binding_id,provider_key,cursor_payload,updated_at) '
        + "VALUES ($1,$2,$3,$4,NULL,'{\"cursor\":\"legacy-synthetic\"}',now())",
      [legacyId, tenant, workspace, cursorBinding]);
      const observed: Array<{ provider: string; cursor: string | undefined }> = [];
      jest.spyOn(registry, 'fetch').mockImplementation(async (input) => {
        observed.push({ provider: input.providerKey, cursor: input.cursor });
        return { items: [], warnings: [], nextCursor: `${input.providerKey}-${observed.length}` };
      });
      const providerCatalogs = new Map<string, string>([['fake-source', catalog]]);
      for (const provider of ['provider-a', 'provider-b']) {
        const providerCatalog = randomUUID();
        await client.query('INSERT INTO source_catalog_entries(id,provider_key,display_name,acquisition_mode,readiness,updated_at) VALUES ($1,$2,$2,$3,$4,now())',
          [providerCatalog, provider, 'fixture', 'test']);
        await client.query('INSERT INTO capability_profiles(id,source_id,version,schema_version,config) VALUES ($1,$2,1,1,$3)',
          [randomUUID(), providerCatalog, {}]);
        providerCatalogs.set(provider, providerCatalog);
      }
      const rebind = async (provider: string) => {
        await cursorRouter!.retire(cursorBinding);
        await client.query('UPDATE source_bindings SET source_catalog_entry_id=$1 WHERE id=$2', [providerCatalogs.get(provider), cursorBinding]);
        await cursorRouter!.provision(cursorBinding, provider);
      };
      await rebind('provider-a');
      await handler.handle(command(cursorBinding, randomUUID(), cursorPolicy, 'provider-a'));
      await rebind('provider-b');
      await handler.handle(command(cursorBinding, randomUUID(), cursorPolicy, 'provider-b'));
      await rebind('provider-a');
      await handler.handle(command(cursorBinding, randomUUID(), cursorPolicy, 'provider-a'));
      expect(observed).toEqual([{ provider: 'provider-a', cursor: undefined },
        { provider: 'provider-b', cursor: undefined }, { provider: 'provider-a', cursor: undefined }]);
      const separated = await client.query('SELECT provider_key,cursor_payload FROM cursor_checkpoints '
        + 'WHERE tenant_id=$1 AND source_binding_id=$2', [tenant, cursorBinding]);
      expect(separated.rows).toHaveLength(4);
      expect(separated.rows).toEqual(expect.arrayContaining([
        { provider_key: null, cursor_payload: { cursor: 'legacy-synthetic' } },
        { provider_key: 'provider-a', cursor_payload: { cursor: 'provider-a-1' } },
        { provider_key: 'provider-a', cursor_payload: { cursor: 'provider-a-3' } },
        { provider_key: 'provider-b', cursor_payload: { cursor: 'provider-b-2' } },
      ]));
      await rebind('fake-source');
      console.info('Synthetic PostgreSQL isolation: cursor');
      await checkCursorAdmissionIsolation(client, moduleRef.get<ScanLeasePort>(INGESTION_SCAN_LEASE),
        moduleRef.get<ScanCursorRepositoryPort>(INGESTION_SCAN_CURSOR_REPOSITORY),
        { tenant, workspace, a: healthyBinding, b: cursorBinding });
      console.info('Synthetic PostgreSQL isolation: article');
      await checkSourceAdmissionArticle(client, moduleRef.get<PrismaIngestionClient>(INGESTION_WORKER_PRISMA_CLIENT),
        moduleRef.get<ScanLeasePort>(INGESTION_SCAN_LEASE), { tenant, workspace, a: healthyBinding, b: cursorBinding });
      console.info('Synthetic PostgreSQL isolation: feed');
      await checkFeedAdmissionIsolation(client, moduleRef.get<PrismaIngestionClient>(INGESTION_WORKER_PRISMA_CLIENT),
        moduleRef.get<ScanLeasePort>(INGESTION_SCAN_LEASE), moduleRef.get<FeedProjectionPort>(INGESTION_FEED_PROJECTION),
        { tenant, workspace, interest, a: healthyBinding, b: cursorBinding });
      console.info('Synthetic PostgreSQL isolation: engagement');
      await checkEngagementAdmissionIsolation(client, moduleRef.get<PrismaIngestionClient>(INGESTION_WORKER_PRISMA_CLIENT),
        moduleRef.get<ScanLeasePort>(INGESTION_SCAN_LEASE), moduleRef.get<FeedProjectionPort>(INGESTION_FEED_PROJECTION),
        moduleRef.get<SourceEngagementProjectionPort>(INGESTION_SOURCE_ENGAGEMENT_PROJECTION),
        { tenant, workspace, interest, a: healthyBinding, b: cursorBinding });
      console.info('Synthetic PostgreSQL isolation: conversation');
      await checkTrendHistoryAdmissionIsolation(client, moduleRef.get<PrismaIngestionClient>(INGESTION_WORKER_PRISMA_CLIENT),
        { tenant, workspace, interest, a: healthyBinding, b: cursorBinding });
      await checkConversationAdmissionIsolation(client, moduleRef.get<PrismaIngestionClient>(INGESTION_WORKER_PRISMA_CLIENT),
        moduleRef.get<ScanLeasePort>(INGESTION_SCAN_LEASE), moduleRef.get<FeedProjectionPort>(INGESTION_FEED_PROJECTION),
        moduleRef.get<ConversationProjectionPort>(INGESTION_CONVERSATION_PROJECTION),
        { tenant, workspace, interest, a: healthyBinding, b: cursorBinding });
      // If the ordinary job lease disappears, release must roll back rather
      // than silently delete the still-authoritative source admission.
      const sourceScope = { tenantId: tenantId(tenant), workspaceId: workspaceId(workspace) };
      const leasePort = moduleRef.get<ScanLeasePort>(INGESTION_SCAN_LEASE);
      const held = await runWithTenantDatabaseAccess(sourceScope, () => leasePort.acquire({ ...sourceScope,
        sourceBindingId: healthyBinding, providerKey: 'fake-source', scanJobId: randomUUID(), workerId: 'synthetic-worker',
        leasedAt: new Date(), ttlSeconds: 60 }));
      expect(held).not.toBeNull();
      await client.query('DELETE FROM scan_leases WHERE tenant_id=$1 AND scan_job_id=$2', [tenant, held!.scanJobId]);
      await expect(runWithTenantDatabaseAccess(sourceScope, () => leasePort.release(held!)))
        .rejects.toThrow('Source admission release mismatch');
      const stillHeld = await client.query('SELECT source_binding_id FROM source_scan_admissions WHERE tenant_id=$1 AND source_binding_id=$2',
        [tenant, healthyBinding]);
      expect(stillHeld.rows).toEqual([{ source_binding_id: healthyBinding }]);
      console.info('Synthetic PostgreSQL isolation: retry preflight');
      await checkRetryPreflightIsolation(client, moduleRef.get<ScanFailureQueuePort & ScanRetryQueuePort>(INGESTION_SCAN_FAILURE_QUEUE),
        handler, { tenant, workspace, interest, stale: { binding: failedBinding, policy: failedPolicy },
          healthy: { binding: cursorBinding, policy: cursorPolicy } });
      console.info('Synthetic PostgreSQL isolation: retry claim');
      await checkRetryClaimIsolation(client, moduleRef.get<ScanFailureQueuePort & ScanRetryQueuePort>(INGESTION_SCAN_FAILURE_QUEUE),
        { tenant, workspace, interest, a: { binding: failedBinding, policy: failedPolicy },
          b: { binding: healthyBinding, policy: healthyPolicy } });
      console.info('Synthetic PostgreSQL isolation: retry fairness');
      await checkRetryFairnessIsolation(client, moduleRef.get<ScanFailureQueuePort & ScanRetryQueuePort>(INGESTION_SCAN_FAILURE_QUEUE),
        { tenant, workspace, interest, a: { binding: failedBinding, policy: failedPolicy },
          b: { binding: healthyBinding, policy: healthyPolicy } });
      console.info('Synthetic PostgreSQL isolation: expired retry');
      await checkExpiredRetryLock(client, moduleRef.get<ScanFailureQueuePort & ScanRetryQueuePort>(INGESTION_SCAN_FAILURE_QUEUE),
        { tenant, workspace, interest, binding: failedBinding, policy: failedPolicy });
      console.info('Synthetic PostgreSQL isolation: retry renewal');
      await checkRetryRenewalIsolation(client, moduleRef.get<ScanFailureQueuePort & ScanRetryQueuePort>(INGESTION_SCAN_FAILURE_QUEUE),
        { tenant, workspace, interest, a: { binding: failedBinding, policy: failedPolicy },
          b: { binding: healthyBinding, policy: healthyPolicy } });
      console.info('Synthetic PostgreSQL isolation: candidate memory');
      await checkCandidateMemoryRefreshRace(client, moduleRef.get<PrismaSourceCandidateMemoryClient>(INGESTION_WORKER_PRISMA_CLIENT),
        { tenant, workspace, interest, binding: healthyBinding, otherBinding: laterBinding });
      console.info('Synthetic PostgreSQL isolation: tenant RLS');
      await checkSourceAdmissionTenantRls(client, databaseUrl!, { tenant, workspace, binding: rlsBinding, catalog });
      console.info('Synthetic PostgreSQL isolation: worker roles');
      await checkScopedWorkerProcesses(client, databaseUrl!, { tenant, workspace, interest,
        a: { binding: scopedA, policy: policyA, role: 'source_worker_fixture_a' },
        b: { binding: scopedB, policy: policyB, role: 'source_worker_fixture_b' } });
      const restarted = await Test.createTestingModule({ imports: [IngestionWorkerModule] })
        .overrideProvider(RegistrySourceFetcherAdapter).useValue(new OneUnavailableSource(failedBinding))
        .overrideProvider(ArticleContentSourceItemEnrichmentAdapter).useValue(noopSourceItemEnrichment).compile();
      await restarted.init();
      try {
        await expect(restarted.get(ExecuteScanCommandHandler).handle(command(failedBinding, failedJob, failedPolicy)))
          .rejects.toThrow('Scan job is already leased');
        await expect(restarted.get(ExecuteScanCommandHandler).handle(command(failedBinding, randomUUID(), failedPolicy)))
          .rejects.toThrow('Scan job is already leased');
      } finally {
        await restarted.close();
      }
      console.info('Synthetic PostgreSQL isolation: parallel acquisition');
      await checkParallelSourcePostgresAcquisition(client,
        moduleRef.get<PrismaIngestionWorkerConnection>(INGESTION_WORKER_PRISMA_CLIENT), cursorRouter,
        databaseUrl!, { tenant, workspace, interest });
      console.info('Synthetic PostgreSQL isolation: feed lock timeout');
      await checkFeedLockTimeoutPostgresAcquisition(client,
        moduleRef.get<PrismaIngestionWorkerConnection>(INGESTION_WORKER_PRISMA_CLIENT), cursorRouter,
        databaseUrl!, { tenant, workspace, interest });
      console.info('Synthetic PostgreSQL isolation: provider initialization');
      await checkProviderInitPostgresAcquisition(client,
        moduleRef.get<PrismaIngestionWorkerConnection>(INGESTION_WORKER_PRISMA_CLIENT), cursorRouter,
        databaseUrl!, { tenant, workspace, interest });
    } finally {
      try { if (moduleRef) await moduleRef.close(); }
      finally {
        try { await cursorRouter?.close(); }
        finally {
          for (const [name, value] of Object.entries(savedEnvironment)) {
            if (value === undefined) delete process.env[name]; else process.env[name] = value;
          }
          await client.end();
        }
      }
    }
  // The controlled lifecycle runner kills the complete test process at 225s.
  // Do not let Jest tear down shared mocks first while a database writer lives.
  }, 240_000);
});
