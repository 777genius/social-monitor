import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import type { FetchSourceItemsCommand, FetchSourceItemsResult } from '@social-monitor/ingestion/ports';
import { CollectionFetchDeadline } from './collection-fetch-deadline';

const command: FetchSourceItemsCommand = { tenantId: tenantId('11111111-1111-4111-8111-111111111111'),
  workspaceId: workspaceId('22222222-2222-4222-8222-222222222222'), sourceBindingId: 'binding',
  scanJobId: 'scan', providerKey: 'reddit', sourceQuery: { mode: 'search', query: 'synthetic' }, correlationId: 'fixture' };

it('never marks a source finished merely because an uncooperative fetch exceeded its deadline', async () => {
  let release!: (value: FetchSourceItemsResult) => void;
  let observedSignal: AbortSignal | undefined;
  const fetcher = new CollectionFetchDeadline({ fetch: async (input) => {
    observedSignal = input.signal;
    return new Promise((resolve) => { release = resolve; });
  } }, 20);
  let settled = false;
  const operation = fetcher.fetch(command).then(() => { settled = true; return undefined; },
    (error: unknown) => { settled = true; return error; });
  try {
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    expect(observedSignal?.aborted).toBe(true);
    expect(settled).toBe(false);
  } finally { release({ items: [] }); }
  expect(await operation).toMatchObject({ kind: 'unavailable', retryable: false });
});
