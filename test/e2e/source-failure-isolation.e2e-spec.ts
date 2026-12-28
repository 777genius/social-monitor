import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { Client } from 'pg';
import { tenantId, workspaceId } from '@social-monitor/shared-kernel';

import { ArticleContentSourceItemEnrichmentAdapter } from '../../apps/ingestion-worker/src/article-content-enrichment.module';
import { IngestionWorkerModule } from '../../apps/ingestion-worker/src/ingestion-worker.module';
import { INGESTION_FEED_PROJECTION } from '../../apps/ingestion-worker/src/ingestion-worker-provider-tokens';
import { InMemoryFeedItemReadRepository } from '../../libs/feed/adapters/persistence/in-memory-feed-item-read.repository';
import { InMemoryScanAttemptRepository } from '../../libs/ingestion/adapters/persistence/in-memory-scan-attempt.repository';
import { InMemoryScanCursorRepository } from '../../libs/ingestion/adapters/persistence/in-memory-scan-cursor.repository';
import { InMemorySourceItemRepository } from '../../libs/ingestion/adapters/persistence/in-memory-source-item.repository';
import { RegistrySourceFetcherAdapter } from '../../libs/ingestion/adapters/source/registry-source-fetcher.adapter';
import { ExecuteScanCommandHandler } from '../../libs/ingestion/interfaces/queue/execute-scan-command.handler';
import { SourceFetchError, noopSourceItemEnrichment, type FeedProjectionPort, type FetchSourceItemsCommand, type SourceFetcherPort } from '../../libs/ingestion/ports';
import { deterministicTestUuid } from './support/deterministic-test-uuid';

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

describe('source failure isolation through the ingestion worker (e2e)', () => {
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
      expect(await cursors.findBySourceBinding({ ...scope, sourceBindingId: 'source-unavailable' })).toBeNull();
      expect(await cursors.findBySourceBinding({ ...scope, sourceBindingId: 'source-healthy' }))
        .toMatchObject({ cursor: 'synthetic-next-cursor' });
      expect(sourceItems.all()).toHaveLength(2);
      expect((await feed.list({ ...scope, interestId: 'interest-fixture', limit: 10 })).items).toHaveLength(2);
    } finally {
      await moduleRef.close();
    }
  });

  it('does not carry an open circuit to a different provider on the same binding', async () => {
    const healthy = new OneUnavailableSource('not-the-binding');
    const calls: string[] = [];
    const fetcher: SourceFetcherPort = {
      async fetch(input) {
        calls.push(input.providerKey);
        if (input.providerKey === 'old-provider') {
          throw new SourceFetchError({ providerKey: input.providerKey, kind: 'unavailable',
            retryable: false, message: 'synthetic old-provider outage' });
        }
        return healthy.fetch(input);
      },
    };
    const moduleRef = await Test.createTestingModule({ imports: [IngestionWorkerModule] })
      .overrideProvider(RegistrySourceFetcherAdapter).useValue(fetcher).compile();
    await moduleRef.init();
    try {
      const handler = moduleRef.get(ExecuteScanCommandHandler);
      const scope = { tenantId: tenantId(deterministicTestUuid('tenant-provider-swap')),
        workspaceId: workspaceId(deterministicTestUuid('workspace-provider-swap')) };
      const command = (providerKey: string, job: string) => ({
        commandId: job, commandType: 'ingestion.scan.execute', schemaVersion: 1,
        correlationId: `correlation-${job}`, causationId: `request-${job}`,
        payload: { ...scope, scanJobId: job, interestId: 'interest-fixture', sourceBindingId: 'binding-fixture',
          scanPolicyId: 'policy-fixture', providerKey,
          sourceQuery: { mode: 'search' as const, query: 'synthetic query' }, retryBudget: 0 },
      });
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        await expect(handler.handle(command('old-provider', `old-scan-${attempt}`)))
          .rejects.toThrow('synthetic old-provider outage');
      }
      await expect(handler.handle(command('new-provider', 'new-scan')))
        .resolves.toMatchObject({ fetched: 2, inserted: 2, projected: 2 });
      expect(calls).toEqual(['old-provider', 'old-provider', 'old-provider', 'new-provider']);
      const cursors = moduleRef.get(InMemoryScanCursorRepository);
      expect(await cursors.findBySourceBinding({ ...scope, sourceBindingId: 'binding-fixture' }))
        .toMatchObject({ cursor: 'synthetic-next-cursor' });
    } finally {
      await moduleRef.close();
    }
  });

  it('keeps source circuits separate when binding and provider names contain separators', async () => {
    const healthy = new OneUnavailableSource('not-the-binding');
    const fetcher: SourceFetcherPort = {
      async fetch(input) {
        if (input.sourceBindingId === 'binding:segment') {
          throw new SourceFetchError({ providerKey: input.providerKey, kind: 'unavailable',
            retryable: false, message: 'synthetic source outage' });
        }
        return healthy.fetch(input);
      },
    };
    const moduleRef = await Test.createTestingModule({ imports: [IngestionWorkerModule] })
      .overrideProvider(RegistrySourceFetcherAdapter).useValue(fetcher).compile();
    await moduleRef.init();
    try {
      const handler = moduleRef.get(ExecuteScanCommandHandler);
      const scope = { tenantId: tenantId(deterministicTestUuid('tenant-circuit-separator')),
        workspaceId: workspaceId(deterministicTestUuid('workspace-circuit-separator')) };
      const command = (binding: string, providerKey: string, job: string) => ({
        commandId: job, commandType: 'ingestion.scan.execute', schemaVersion: 1,
        correlationId: 'synthetic-correlation', causationId: 'synthetic-request',
        payload: { ...scope, scanJobId: job, interestId: 'interest-fixture', sourceBindingId: binding,
          scanPolicyId: 'policy-fixture', providerKey,
          sourceQuery: { mode: 'search' as const, query: 'synthetic query' }, retryBudget: 0 },
      });
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        await expect(handler.handle(command('binding:segment', 'source', `failed-${attempt}`)))
          .rejects.toThrow('synthetic source outage');
      }
      await expect(handler.handle(command('binding', 'segment:source', 'healthy')))
        .resolves.toMatchObject({ inserted: 2, projected: 2 });
      const cursors = moduleRef.get(InMemoryScanCursorRepository);
      expect(await cursors.findBySourceBinding({ ...scope, sourceBindingId: 'binding:segment' })).toBeNull();
      expect(await cursors.findBySourceBinding({ ...scope, sourceBindingId: 'binding' }))
        .toMatchObject({ cursor: 'synthetic-next-cursor' });
    } finally {
      await moduleRef.close();
    }
  });
});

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
      await client.query('INSERT INTO tenants(id,slug,name,updated_at) VALUES ($1,$2,$3,now())', [tenant, `test-${tenant}`, 'Synthetic tenant']);
      await client.query('INSERT INTO workspaces(id,tenant_id,slug,name,updated_at) VALUES ($1,$2,$3,$4,now())', [workspace, tenant, 'test-workspace', 'Synthetic workspace']);
      await client.query('INSERT INTO interests(id,tenant_id,workspace_id,name,query,updated_at) VALUES ($1,$2,$3,$4,$5,now())',
        [interest, tenant, workspace, 'Synthetic interest', 'synthetic query']);
      await client.query('INSERT INTO source_catalog_entries(id,provider_key,display_name,acquisition_mode,readiness,updated_at) VALUES ($1,$2,$3,$4,$5,now())',
        [catalog, `fake-${catalog}`, 'Synthetic source', 'fixture', 'test']);
      for (const [binding, policy] of [[failedBinding, failedPolicy], [healthyBinding, healthyPolicy],
        [partialBinding, partialPolicy], [laterBinding, laterPolicy]]) {
        await client.query('INSERT INTO source_bindings(id,tenant_id,workspace_id,interest_id,source_catalog_entry_id,capability_profile_version,status,config,updated_at) VALUES ($1,$2,$3,$4,$5,1,$6,$7,now())',
          [binding, tenant, workspace, interest, catalog, 'ENABLED', {}]);
        await client.query('INSERT INTO scan_policies(id,tenant_id,workspace_id,source_binding_id,interval_seconds,freshness_seconds,retry_budget,next_run_at,updated_at) VALUES ($1,$2,$3,$4,3600,3600,0,now(),now())',
          [policy, tenant, workspace, binding]);
      }
      process.env.DATABASE_URL = databaseUrl!;
      process.env.INGESTION_WORKER_PERSISTENCE = 'prisma';
      process.env.POSTGRES_RUNTIME_PROCESS = 'ingestion-worker';
      process.env.POSTGRES_RUNTIME_POOL_MIN = '0';
      process.env.POSTGRES_RUNTIME_POOL_MAX = '2';
      moduleRef = await Test.createTestingModule({ imports: [IngestionWorkerModule] })
        .overrideProvider(RegistrySourceFetcherAdapter).useValue(new OneUnavailableSource(failedBinding))
        .overrideProvider(ArticleContentSourceItemEnrichmentAdapter).useValue(noopSourceItemEnrichment).compile();
      await moduleRef.init();
      const handler = moduleRef.get(ExecuteScanCommandHandler);
      const command = (binding: string, job: string, policy: string) => ({
        commandId: job, commandType: 'ingestion.scan.execute', schemaVersion: 1,
        correlationId: `correlation-${job}`, causationId: `request-${job}`,
        payload: { tenantId: tenant, workspaceId: workspace, scanJobId: job, interestId: interest,
          sourceBindingId: binding, scanPolicyId: policy, providerKey: 'fake-source',
          sourceQuery: { mode: 'search' as const, query: 'synthetic query' }, retryBudget: 0 },
      });
      await expect(handler.handle(command(failedBinding, failedJob, failedPolicy))).rejects.toThrow('synthetic provider rate limit');
      await expect(handler.handle(command(healthyBinding, healthyJob, healthyPolicy))).resolves.toMatchObject({ fetched: 2, inserted: 2, projected: 2 });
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
    } finally {
      if (moduleRef) await moduleRef.close();
      for (const [name, value] of Object.entries(savedEnvironment)) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
      await client.end();
    }
  }, 30_000);
});
