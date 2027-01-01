import { useSourceIsolationTestEnvironment } from './support/source-isolation-test-env';
import { Test } from '@nestjs/testing';
import { tenantId, workspaceId } from '@social-monitor/shared-kernel';

import { IngestionWorkerModule } from '../../apps/ingestion-worker/src/ingestion-worker.module';
import { InMemoryScanCursorRepository } from '../../libs/ingestion/adapters/persistence/in-memory-scan-cursor.repository';
import { RegistrySourceFetcherAdapter } from '../../libs/ingestion/adapters/source/registry-source-fetcher.adapter';
import { ExecuteScanCommandHandler } from '../../libs/ingestion/interfaces/queue/execute-scan-command.handler';
import type { SourceFetcherPort } from '../../libs/ingestion/ports';
import { deterministicTestUuid } from './support/deterministic-test-uuid';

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

describe('concurrent source cursor isolation (e2e)', () => {
  it('does not replace a newer source cursor when an older scan finishes late', async () => {
    let releaseOlder!: () => void;
    let markOlderStarted!: () => void;
    let markNewerStarted!: () => void;
    const olderStarted = new Promise<void>((resolve) => { markOlderStarted = resolve; });
    const newerStarted = new Promise<void>((resolve) => { markNewerStarted = resolve; });
    const holdOlder = new Promise<void>((resolve) => { releaseOlder = resolve; });
    const fetcher: SourceFetcherPort = {
      async fetch(command) {
        if (command.scanJobId === 'older-scan') {
          markOlderStarted();
          await holdOlder;
          return { items: [], warnings: [], nextCursor: 'older-cursor' };
        }
        if (command.scanJobId === 'newer-scan') markNewerStarted();
        return { items: [], warnings: [], nextCursor: command.scanJobId.startsWith('newer-scan')
          ? 'newer-cursor' : 'independent-cursor' };
      },
    };
    const moduleRef = await Test.createTestingModule({ imports: [IngestionWorkerModule] })
      .overrideProvider(RegistrySourceFetcherAdapter).useValue(fetcher).compile();
    await moduleRef.init();
    try {
      const handler = moduleRef.get(ExecuteScanCommandHandler);
      const scope = { tenantId: tenantId(deterministicTestUuid('tenant-cursor-race')),
        workspaceId: workspaceId(deterministicTestUuid('workspace-cursor-race')) };
      const command = (job: string, binding: string) => ({
        commandId: job, commandType: 'ingestion.scan.execute', schemaVersion: 1,
        correlationId: `correlation-${job}`, causationId: `request-${job}`,
        payload: { ...scope, scanJobId: job, interestId: 'interest-fixture', sourceBindingId: binding,
          scanPolicyId: `policy-${binding}`, providerKey: 'fake-source',
          sourceQuery: { mode: 'search' as const, query: 'synthetic query' }, retryBudget: 0 },
      });
      const older = handler.handle(command('older-scan', 'binding-a')).then(
        () => ({ status: 'succeeded' as const }),
        () => ({ status: 'rejected' as const }),
      );
      await olderStarted;
      await handler.handle(command('independent-scan', 'binding-b'));
      const newerPending = handler.handle(command('newer-scan', 'binding-a')).then(
        () => ({ status: 'succeeded' as const }),
        () => ({ status: 'rejected' as const }),
      );
      // If a source-scoped lease queues rather than rejects the second scan,
      // let the older scan finish. If the second fetch actually started,
      // hold the older scan until the newer result has been persisted.
      const overlap = await Promise.race([
        newerStarted.then(() => 'started' as const),
        newerPending.then(() => 'settled' as const),
        new Promise<'waiting'>((resolve) => setTimeout(() => resolve('waiting'), 500)),
      ]);
      if (overlap === 'started') await newerPending;
      releaseOlder();
      await older;
      const newer = await newerPending;
      // A source-scoped lease may reject the overlapping delivery; retry only
      // after the older attempt has actually finished in that permitted case.
      if (newer.status === 'rejected') {
        await handler.handle(command('newer-scan-retry', 'binding-a'));
      }
      const cursors = moduleRef.get(InMemoryScanCursorRepository);
      expect(await cursors.findBySourceBinding({ ...scope, sourceBindingId: 'binding-b', providerKey: 'fake-source' }))
        .toMatchObject({ cursor: 'independent-cursor' });
      expect(await cursors.findBySourceBinding({ ...scope, sourceBindingId: 'binding-a', providerKey: 'fake-source' }))
        .toMatchObject({ cursor: 'newer-cursor' });
    } finally {
      releaseOlder();
      await moduleRef.close();
    }
  }, 15_000);
});
