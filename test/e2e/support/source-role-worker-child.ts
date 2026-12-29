import { Test } from '@nestjs/testing';
import { lstatSync, realpathSync } from 'node:fs';
import { Client } from 'pg';
import { CryptoIdGenerator, tenantId, workspaceId } from '@social-monitor/shared-kernel';
import { runWithTenantDatabaseAccess } from '@social-monitor/platform-persistence';
import { PrismaScanLeaseAdapter } from '../../../libs/ingestion/adapters/persistence/prisma/prisma-scan-lease.adapter';
import { resolveAttemptAdmissionId } from '../../../libs/ingestion/adapters/persistence/prisma/prisma-attempt-admission-id';
import type { PrismaIngestionClient } from '../../../libs/ingestion/adapters/persistence/prisma/prisma-ingestion-client';
import { PrismaSourceObservationInbox } from '../../../libs/ingestion/adapters/persistence/prisma/prisma-source-observation-inbox';
import { PrismaSourceObservationBatchReader } from '../../../libs/ingestion/adapters/persistence/prisma/prisma-source-observation-batch-reader';
import { createSourceBinding } from '../../../libs/ingestion/domain';
import { captureSourceObservations } from '../../../libs/ingestion/features/execute-scan/capture-source-observations';
import { stageSourceObservations } from '../../../libs/ingestion/features/execute-scan/stage-source-observations';

import { ArticleContentSourceItemEnrichmentAdapter } from '../../../apps/ingestion-worker/src/article-content-enrichment.module';
import { IngestionWorkerModule } from '../../../apps/ingestion-worker/src/ingestion-worker.module';
import { ExperimentalStagedBatchProjector } from '../../../apps/ingestion-worker/src/adapters/feed/experimental-staged-batch-projector';
import { ExperimentalStagedItemProjector } from '../../../apps/ingestion-worker/src/adapters/feed/experimental-staged-item-projector';
import { ExperimentalStagedCursorReader } from '../../../apps/ingestion-worker/src/adapters/feed/experimental-staged-cursor-reader';
import { AesGcmStagedCursorProtector } from '../../../libs/ingestion/adapters/security/aes-gcm-staged-cursor-protector';
import { ExperimentalStagedProjectionProgress } from '../../../apps/ingestion-worker/src/adapters/feed/experimental-staged-projection-progress';
import { INGESTION_EXPERIMENTAL_SOURCE_OBSERVATION_INBOX, INGESTION_FEED_PROJECTION, INGESTION_SCAN_CURSOR_REPOSITORY, INGESTION_SCAN_LEASE, INGESTION_WORKER_PRISMA_CLIENT } from '../../../apps/ingestion-worker/src/ingestion-worker-provider-tokens';
import { RegistrySourceFetcherAdapter } from '../../../libs/ingestion/adapters/source/registry-source-fetcher.adapter';
import { ExecuteScanCommandHandler } from '../../../libs/ingestion/interfaces/queue/execute-scan-command.handler';
import { SourceFetchError, noopSourceItemEnrichment, type FeedProjectionPort, type ScanLeasePort, type ScanCursorRepositoryPort, type SourceFetcherPort, type SourceObservationInboxPort } from '../../../libs/ingestion/ports';

type Fixture = { tenant: string; workspace: string; interest: string; binding: string; policy: string; job: string;
  role: string; mode: 'hold' | 'hold-after-projection' | 'hold-before-projection' | 'hold-before-cursor' | 'run' | 'fail' | 'stage' | 'stage-empty' | 'read-staged' | 'stage-run' | 'project-shared' | 'project-independent' | 'project-conflict' | 'project-progress' | 'project-batch' | 'capture-only' };
const run = async (): Promise<void> => {
  const input = process.env.SOURCE_ISOLATION_TEST_DATABASE_URL;
  const root = process.env.SOURCE_ISOLATION_TEST_PG_ROOT;
  const raw = process.env.SOURCE_ROLE_WORKER_FIXTURE;
  if (!input || !root || !raw || !process.send) throw new Error('Missing private test cluster');
  const fixture = JSON.parse(raw) as Fixture;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  if (Object.keys(fixture).sort().join(',') !== 'binding,interest,job,mode,policy,role,tenant,workspace' ||
      ![fixture.tenant, fixture.workspace, fixture.interest, fixture.binding, fixture.policy, fixture.job].every((v) => uuid.test(v)) ||
      !(['source_worker_fixture_a', 'source_worker_fixture_b', 'source_projector_fixture_a', 'source_projector_fixture_b'].includes(fixture.role) ||
        /^sm_capture_[0-9a-f]{32}$/.test(fixture.role)) ||
      !['hold', 'hold-after-projection', 'hold-before-projection', 'hold-before-cursor', 'run', 'fail', 'stage', 'stage-empty', 'read-staged', 'stage-run', 'project-shared', 'project-independent', 'project-conflict', 'project-progress', 'project-batch', 'capture-only'].includes(fixture.mode)) throw new Error('Invalid synthetic worker scope');
  if ((fixture.role.startsWith('sm_capture_') && fixture.mode !== 'capture-only') ||
      fixture.mode.startsWith('project-') !== fixture.role.startsWith('source_projector_')) {
    throw new Error('Invalid synthetic worker purpose');
  }
  const url = new URL(input);
  if (url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' || !url.port ||
      ['5432', '5433'].includes(url.port) || url.password || url.search || url.hash ||
      !/^test_source_isolation_[a-z0-9_]+$/.test(url.pathname.slice(1)) ||
      !/^\/tmp\/TEST-source-isolation-pg\.[A-Za-z0-9]+$/.test(root)) throw new Error('Invalid private test cluster');
  const info = lstatSync(root), dataInfo = lstatSync(`${root}/data`);
  if (!info.isDirectory() || !dataInfo.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    throw new Error('Private test cluster custody mismatch');
  }
  const admin = new Client({ connectionString: input });
  await admin.connect();
  try {
    const result = await admin.query<{ data: string; db: string; version: number }>(
      "SELECT current_setting('data_directory') AS data,current_database() AS db,current_setting('server_version_num')::int AS version");
    if (realpathSync(result.rows[0]!.data) !== realpathSync(`${root}/data`) ||
        result.rows[0]!.db !== url.pathname.slice(1) || result.rows[0]!.version < 170000) {
      throw new Error('Private test cluster identity mismatch');
    }
  } finally { await admin.end(); }
  url.username = fixture.role;
  process.env.DATABASE_URL = url.toString();
  process.env.INGESTION_WORKER_PERSISTENCE = 'prisma';
  process.env.POSTGRES_RUNTIME_PROCESS = 'ingestion-worker';
  process.env.POSTGRES_RUNTIME_POOL_MIN = '0';
  process.env.POSTGRES_RUNTIME_POOL_MAX = '2';
  const fetcher: SourceFetcherPort = { fetch: async () => {
    if (fixture.mode === 'fail') throw new SourceFetchError({ providerKey: 'fake-source', kind: 'rate_limited',
      retryable: true, message: 'synthetic provider rate limit' });
    if (fixture.mode === 'hold') {
      process.send!({ kind: 'held' });
      await new Promise<void>((resolve) => {
        process.on('message', (message: unknown) => { if (message === 'resume') resolve(); });
      });
    }
    const items = [{ externalId: fixture.mode === 'stage-run' ? 'shared-staged-fixture' : `synthetic-${fixture.job}`,
      canonicalUrl: `https://example.test/${fixture.job}`, title: 'Synthetic post', body: 'Synthetic body',
      publishedAt: new Date('2026-12-05T10:00:00Z') }];
    if (fixture.mode === 'stage-run') items.push({ externalId: 'independent-staged-fixture',
      canonicalUrl: 'https://example.test/independent', title: 'Independent post', body: 'Synthetic body',
      publishedAt: new Date('2026-12-05T10:01:00Z') });
    return { items, nextCursor: 'synthetic-cursor', warnings: [],
      ...(fixture.mode === 'stage-run' && fixture.role === 'source_worker_fixture_b' ? { telemetry: {
        targetItemCount: 5, collectedItemCount: 2, acceptedItemCount: 2, outsideWindowItemCount: 0,
        pageCount: 1, paginationDuplicateItemCount: 0, paginationStopReason: 'partial_retryable_failure' as const,
        rateLimitEventCount: 1, collectionComplete: false, contentComplete: false, backfillPending: true,
      } } : {}) };
  } };
  let activePrisma: unknown;
  // Deliberately synthetic key, used only by this verified disposable cluster.
  const cursorProtector = new AesGcmStagedCursorProtector('fixture-v1', new Map([['fixture-v1', Buffer.alloc(32, 7)]]));
  const inbox: SourceObservationInboxPort | null = fixture.mode !== 'stage-run' ? null : {
    stage: async (command) => {
      await new PrismaSourceObservationInbox(activePrisma, new CryptoIdGenerator(), cursorProtector).stage(command);
      process.send!({ kind: 'worker-staged' });
      await new Promise<void>((resolve) => {
        process.on('message', (message: unknown) => { if (message === 'resume') resolve(); });
      });
    },
  };
  const moduleRef = await Test.createTestingModule({ imports: [IngestionWorkerModule] })
    .overrideProvider(RegistrySourceFetcherAdapter).useValue(fetcher)
    .overrideProvider(ArticleContentSourceItemEnrichmentAdapter).useValue(noopSourceItemEnrichment)
    .overrideProvider(INGESTION_EXPERIMENTAL_SOURCE_OBSERVATION_INBOX).useValue(inbox).compile();
  try {
    await moduleRef.init();
    activePrisma = moduleRef.get<unknown>(INGESTION_WORKER_PRISMA_CLIENT);
    if (fixture.mode === 'capture-only') {
      const scope = { tenantId: tenantId(fixture.tenant), workspaceId: workspaceId(fixture.workspace) };
      const command = { ...scope, scanJobId: fixture.job, interestId: fixture.interest,
        sourceBindingId: fixture.binding, scanPolicyId: fixture.policy, providerKey: 'fake-source',
        sourceQuery: { mode: 'search' as const, query: 'synthetic query' }, correlationId: 'fixture', causationId: 'fixture' };
      const leasePort: ScanLeasePort = fixture.role.startsWith('sm_capture_')
        ? new PrismaScanLeaseAdapter(activePrisma as PrismaIngestionClient, new CryptoIdGenerator(), resolveAttemptAdmissionId)
        : moduleRef.get<ScanLeasePort>(INGESTION_SCAN_LEASE);
      const started = new Date();
      const lease = await runWithTenantDatabaseAccess(scope, () => leasePort.acquire({ ...scope, scanJobId: fixture.job,
        sourceBindingId: fixture.binding, providerKey: command.providerKey, workerId: 'capture-fixture', leasedAt: started, ttlSeconds: 120 }));
      if (lease === null) throw new Error('Synthetic capture admission unavailable');
      try {
        const result = await runWithTenantDatabaseAccess(scope, () => captureSourceObservations(command,
          createSourceBinding(command), lease, started, { fetcher,
            cursors: moduleRef.get<ScanCursorRepositoryPort>(INGESTION_SCAN_CURSOR_REPOSITORY),
            inbox: new PrismaSourceObservationInbox(activePrisma, new CryptoIdGenerator(), cursorProtector), now: () => new Date() }));
        process.send!({ kind: 'captured-only', ...result });
        await new Promise<void>(resolve => { process.on('message', (message: unknown) => { if (message === 'resume') resolve(); }); });
      } finally { await runWithTenantDatabaseAccess(scope, () => leasePort.release(lease)); }
      process.send!({ kind: 'capture-released' });
      return;
    }
    if (fixture.mode === 'project-batch') {
      const scope = { tenantId: tenantId(fixture.tenant), workspaceId: workspaceId(fixture.workspace),
        sourceBindingId: fixture.binding, scanJobId: fixture.job, providerKey: 'fake-source' };
      try {
        const batch = new ExperimentalStagedBatchProjector({ reader: new PrismaSourceObservationBatchReader(activePrisma),
          itemProjector: new ExperimentalStagedItemProjector(activePrisma, new CryptoIdGenerator()),
          progress: new ExperimentalStagedProjectionProgress(activePrisma) });
        const result = await runWithTenantDatabaseAccess(scope, () => batch.project(scope, 100));
        process.send!({ kind: 'projected-batch', ...result });
      } catch { process.send!({ kind: 'project-batch-failed' }); }
      return;
    }
    if (fixture.mode === 'project-progress') {
      const scope = { tenantId: tenantId(fixture.tenant), workspaceId: workspaceId(fixture.workspace) };
      try {
        const progress = await runWithTenantDatabaseAccess(scope, () => new ExperimentalStagedProjectionProgress(activePrisma).check({
          ...scope, sourceBindingId: fixture.binding, scanJobId: fixture.job, providerKey: 'fake-source' }));
        process.send!({ kind: 'progress', progress });
      } catch { process.send!({ kind: 'progress-failed' }); }
      return;
    }
    if (fixture.mode === 'project-shared' || fixture.mode === 'project-independent' || fixture.mode === 'project-conflict') {
      const scope = { tenantId: tenantId(fixture.tenant), workspaceId: workspaceId(fixture.workspace) };
      const command = { ...scope, sourceBindingId: fixture.binding, scanJobId: fixture.job, providerKey: 'fake-source',
        externalId: fixture.mode === 'project-shared' ? 'shared-staged-fixture' : 'independent-staged-fixture' };
      try {
        const before = await runWithTenantDatabaseAccess(scope, () => new ExperimentalStagedProjectionProgress(activePrisma).check(command));
        const result = await runWithTenantDatabaseAccess(scope, () =>
          new ExperimentalStagedItemProjector(activePrisma, new CryptoIdGenerator()).project(command));
        const after = await runWithTenantDatabaseAccess(scope, () => new ExperimentalStagedProjectionProgress(activePrisma).check(command));
        const cursor = await runWithTenantDatabaseAccess(scope, () => new ExperimentalStagedCursorReader(activePrisma, cursorProtector).read(command));
        process.send!({ kind: 'projected-stage', feedItemId: result.feedItemId, before, after,
          cursorRecovered: cursor.baseCursor === 'synthetic-cursor' && cursor.nextCursor === 'synthetic-cursor' });
      } catch (error) {
        process.send!({ kind: 'project-stage-failed', lockTimeout: error instanceof Error && /lock timeout|55P03/i.test(error.message) });
      }
      return;
    }
    if (fixture.mode === 'read-staged') {
      const scope = { tenantId: tenantId(fixture.tenant), workspaceId: workspaceId(fixture.workspace) };
      const verified = await runWithTenantDatabaseAccess(scope, () => new PrismaSourceObservationBatchReader(
        moduleRef.get<unknown>(INGESTION_WORKER_PRISMA_CLIENT)).read({ ...scope, sourceBindingId: fixture.binding,
        scanJobId: fixture.job, providerKey: 'fake-source' }));
      process.send!({ kind: 'read-staged', verifiedCount: verified.length });
      return;
    }
    if (fixture.mode === 'stage-empty') {
      const inbox = new PrismaSourceObservationInbox(moduleRef.get<unknown>(INGESTION_WORKER_PRISMA_CLIENT), new CryptoIdGenerator());
      const scope = { tenantId: tenantId(fixture.tenant), workspaceId: workspaceId(fixture.workspace) };
      const command = { ...scope, sourceBindingId: fixture.binding, scanJobId: fixture.job,
        providerKey: 'fake-source', observedAt: new Date('2026-12-01T00:00:01Z'), items: [] };
      await runWithTenantDatabaseAccess(scope, () => stageSourceObservations(inbox, command));
      await runWithTenantDatabaseAccess(scope, () => stageSourceObservations(inbox, command));
      let changedRejected = false;
      try { await runWithTenantDatabaseAccess(scope, () => stageSourceObservations(inbox, { ...command, items: [{
        externalId: 'synthetic', canonicalUrl: 'https://example.test/', title: '', body: '', publishedAt: new Date('2026-12-01T00:00:00Z'),
      }] })); } catch { changedRejected = true; }
      const verified = await runWithTenantDatabaseAccess(scope, () => new PrismaSourceObservationBatchReader(
        moduleRef.get<unknown>(INGESTION_WORKER_PRISMA_CLIENT)).read(command));
      process.send!({ kind: 'empty-staged', changedRejected, verifiedCount: verified.length });
      return;
    }
    if (fixture.mode === 'stage') {
      const client: unknown = moduleRef.get(INGESTION_WORKER_PRISMA_CLIENT);
      const inbox = new PrismaSourceObservationInbox(client, new CryptoIdGenerator());
      const scope = { tenantId: tenantId(fixture.tenant), workspaceId: workspaceId(fixture.workspace) };
      const item = { externalId: 'same-synthetic-item', canonicalUrl: 'https://example.test/post?token=fixture-secret-value',
        title: 'Synthetic title', body: 'Synthetic body', publishedAt: new Date('2026-12-01T00:00:00Z'),
        metadata: { accessToken: 'fixture-secret-value' } };
      const command = { ...scope, sourceBindingId: fixture.binding, scanJobId: fixture.job,
        providerKey: 'fake-source', observedAt: new Date('2026-12-01T00:00:01Z'), items: [item] };
      await runWithTenantDatabaseAccess(scope, () => stageSourceObservations(inbox, command));
      await runWithTenantDatabaseAccess(scope, () => stageSourceObservations(inbox, command));
      let mismatchRejected = false;
      try {
        await runWithTenantDatabaseAccess(scope, () => stageSourceObservations(inbox, { ...command, items: [
          { ...item, title: 'Conflicting title' }, { ...item, externalId: 'must-roll-back' },
        ] }));
      } catch { mismatchRejected = true; }
      let subsetRejected = false;
      try { await runWithTenantDatabaseAccess(scope, () => stageSourceObservations(inbox, { ...command, items: [] })); }
      catch { subsetRejected = true; }
      let supersetRejected = false;
      try { await runWithTenantDatabaseAccess(scope, () => stageSourceObservations(inbox, { ...command, items: [
        item, { ...item, externalId: 'must-not-append' },
      ] })); } catch { supersetRejected = true; }
      const verified = await runWithTenantDatabaseAccess(scope, () => new PrismaSourceObservationBatchReader(client).read(command));
      let contextRejected = false;
      try { await runWithTenantDatabaseAccess(scope, () => stageSourceObservations(inbox, { ...command,
        projectionContextDigest: '0'.repeat(64) })); } catch { contextRejected = true; }
      let evidenceRejected = false;
      try { await runWithTenantDatabaseAccess(scope, () => stageSourceObservations(inbox, { ...command,
        fetchEvidence: { schemaVersion: 1, returnedItemCount: 1, conversationUnitCount: 0,
          hasBaseCursor: false, hasNextCursor: false, warningCount: 0, telemetryState: 'absent' } })); }
      catch { evidenceRejected = true; }
      process.send!({ kind: 'staged', mismatchRejected, subsetRejected, supersetRejected, contextRejected, evidenceRejected, verifiedCount: verified.length });
      return;
    }
    if (fixture.mode === 'hold-before-projection') {
      const projection = moduleRef.get<FeedProjectionPort>(INGESTION_FEED_PROJECTION);
      const original = projection.project.bind(projection);
      projection.project = async (command) => {
        process.send!({ kind: 'projection-held' });
        await new Promise<void>((resolve) => {
          process.on('message', (message: unknown) => { if (message === 'resume') resolve(); });
        });
        return original(command);
      };
    }
    if (fixture.mode === 'hold-before-cursor') {
      const cursors = moduleRef.get<ScanCursorRepositoryPort>(INGESTION_SCAN_CURSOR_REPOSITORY);
      const original = cursors.save.bind(cursors);
      cursors.save = async (command) => {
        process.send!({ kind: 'cursor-held' });
        await new Promise<void>((resolve) => {
          process.on('message', (message: unknown) => { if (message === 'resume') resolve(); });
        });
        return original(command);
      };
    }
    if (fixture.mode === 'hold-after-projection') {
      const projection = moduleRef.get<FeedProjectionPort>(INGESTION_FEED_PROJECTION);
      const original = projection.project.bind(projection);
      projection.project = async (command) => {
        const result = await original(command);
        process.send!({ kind: 'projected-and-held' });
        await new Promise<void>((resolve) => {
          process.on('message', (message: unknown) => { if (message === 'resume') resolve(); });
        });
        return result;
      };
    }
    const handler = moduleRef.get(ExecuteScanCommandHandler);
    try {
      const result = await handler.handle({ commandId: fixture.job, commandType: 'ingestion.scan.execute', schemaVersion: 1,
        correlationId: 'synthetic-correlation', causationId: 'synthetic-cause', payload: {
          tenantId: fixture.tenant, workspaceId: fixture.workspace, interestId: fixture.interest,
          sourceBindingId: fixture.binding, scanPolicyId: fixture.policy, scanJobId: fixture.job,
          providerKey: 'fake-source', sourceQuery: { mode: 'search', query: 'synthetic query' }, retryBudget: 0,
        } });
      process.send!({ kind: 'succeeded', fetched: result.fetched, projected: result.projected });
    } catch (error) {
      process.send!({ kind: 'rejected', leaseHeld: error instanceof Error && error.message === 'Scan job is already leased' });
    }
  } finally { await moduleRef.close(); }
};
void run().then(() => process.disconnect?.(), () => { process.stderr.write('Synthetic worker fixture failed\n'); process.exitCode = 1; process.disconnect?.(); });
