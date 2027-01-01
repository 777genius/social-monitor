import { useSourceIsolationTestEnvironment } from './support/source-isolation-test-env';
import { Test } from '@nestjs/testing';
import { tenantId, workspaceId } from '@social-monitor/shared-kernel';

import { IngestionWorkerModule } from '../../apps/ingestion-worker/src/ingestion-worker.module';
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

describe('provider-specific cursor isolation (e2e)', () => {
  it('does not reuse or overwrite another provider cursor on the same binding', async () => {
    const seen: Array<{ provider: string; cursor: string | undefined }> = [];
    const fetcher: SourceFetcherPort = { fetch: async (command) => {
      seen.push({ provider: command.providerKey, cursor: command.cursor });
      return { items: [], warnings: [], nextCursor: `${command.providerKey}-${seen.length}` };
    } };
    const moduleRef = await Test.createTestingModule({ imports: [IngestionWorkerModule] })
      .overrideProvider(RegistrySourceFetcherAdapter).useValue(fetcher).compile();
    await moduleRef.init();
    try {
      const handler = moduleRef.get(ExecuteScanCommandHandler);
      const scope = { tenantId: tenantId(deterministicTestUuid('provider-cursor-tenant')),
        workspaceId: workspaceId(deterministicTestUuid('provider-cursor-workspace')) };
      const scan = (job: string, providerKey: string) => handler.handle({ commandId: job,
        commandType: 'ingestion.scan.execute', schemaVersion: 1, correlationId: 'fixture', causationId: 'fixture',
        payload: { ...scope, scanJobId: job, interestId: 'fixture-interest', sourceBindingId: 'fixture-binding',
          scanPolicyId: 'fixture-policy', providerKey, sourceQuery: { mode: 'search', query: 'synthetic' }, retryBudget: 0 } });
      await scan('provider-a-first', 'provider-a');
      await scan('provider-b-first', 'provider-b');
      await scan('provider-a-second', 'provider-a');
      expect(seen).toEqual([{ provider: 'provider-a', cursor: undefined },
        { provider: 'provider-b', cursor: undefined }, { provider: 'provider-a', cursor: 'provider-a-1' }]);
    } finally { await moduleRef.close(); }
  });
});
