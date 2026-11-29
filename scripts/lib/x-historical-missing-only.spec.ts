import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import type { FetchSourceItemsCommand, FetchedSourceItem, SourceFetcherPort } from '@social-monitor/ingestion/ports';
import { readExistingXIdentities, XMissingOnlyFetcher, xInsertOnlyFeedTransaction } from './x-historical-missing-only';

const scope = {
  tenantId: tenantId('00000000-0000-7000-8000-000000000001'),
  workspaceId: workspaceId('00000000-0000-7000-8000-000000000002'),
  interestId: '00000000-0000-7000-8000-000000000003',
  sourceBindingId: '00000000-0000-7000-8000-000000000004',
  providerKey: 'x-twitter',
};
const command: FetchSourceItemsCommand = {
  ...scope, scanJobId: 'scan-1', correlationId: 'correlation',
  sourceQuery: { mode: 'search', query: 'example' },
};
const item = (id: string, body = 'new'): FetchedSourceItem => ({
  externalId: `x-twitter:${id}`, canonicalUrl: `https://x.com/example/status/${id}`,
  title: 'post', body, publishedAt: new Date('2026-11-25T12:00:00Z'),
});

describe('historical X missing-only collection', () => {
  it('keeps existing source/feed identities untouched and preserves original observation telemetry', async () => {
    const delegate: SourceFetcherPort = { fetch: async () => ({
      items: [item('1', 'sparse replacement'), item('2'), item('3')], nextCursor: 'live-cursor',
      telemetry: { targetItemCount: 250, collectedItemCount: 250, acceptedItemCount: 3,
        outsideWindowItemCount: 247, pageCount: 1, paginationDuplicateItemCount: 0,
        paginationStopReason: 'target_items', rateLimitEventCount: 0 },
    }) };
    const lookup = jest.fn(async () => ['x-twitter:1', 'x-twitter:3']);
    const fetcher = new XMissingOnlyFetcher(delegate, [scope], lookup);
    const result = await fetcher.fetch(command);
    expect(result.items.map(value => value.externalId)).toEqual(['x-twitter:2']);
    expect(result).not.toHaveProperty('nextCursor');
    expect(result.telemetry?.collectedItemCount).toBe(250);
    expect(fetcher.skippedByScan.get('scan-1')).toBe(2);
    expect(lookup).toHaveBeenCalledWith(scope, [
      { externalId: 'x-twitter:1', feedKey: 'https://x.com/example/status/1' },
      { externalId: 'x-twitter:2', feedKey: 'https://x.com/example/status/2' },
      { externalId: 'x-twitter:3', feedKey: 'https://x.com/example/status/3' },
    ]);
  });

  it('fails closed on an unrelated scope, a lookup error, or unrequested identities', async () => {
    const delegate = { fetch: jest.fn(async () => ({ items: [item('1')] })) };
    const fetcher = new XMissingOnlyFetcher(delegate, [scope], async () => { throw new Error('read failed'); });
    await expect(fetcher.fetch({ ...command, workspaceId: workspaceId('different') })).rejects.toThrow('scoped binding');
    expect(delegate.fetch).not.toHaveBeenCalled();
    await expect(fetcher.fetch(command)).rejects.toThrow('read failed');
    const wrongLookup = new XMissingOnlyFetcher(delegate, [scope], async () => ['x-twitter:other']);
    await expect(wrongLookup.fetch(command)).rejects.toThrow('unrequested identity');
  });

  it('rejects ambiguous targets, duplicate identities, and unexpected conversation units', async () => {
    const once = { fetch: async () => ({ items: [item('1')] }) };
    await expect(new XMissingOnlyFetcher(once, [scope, scope], async () => []).fetch(command)).rejects.toThrow('scoped binding');
    const duplicate = { fetch: async () => ({ items: [item('1'), item('1')] }) };
    await expect(new XMissingOnlyFetcher(duplicate, [scope], async () => []).fetch(command)).rejects.toThrow('duplicate identities');
    const conversations = { fetch: async () => ({ items: [], conversationUnits: [{ rootExternalId: 'x-twitter:1' }] }) };
    await expect(new XMissingOnlyFetcher(conversations as unknown as SourceFetcherPort, [scope], async () => []).fetch(command))
      .rejects.toThrow('conversation units');
  });

  it('passes JSON values as bound parameters in the scoped source/feed lookup', async () => {
    const query = jest.fn(async () => [{ external_id: 'x-twitter:1' }]);
    const candidates = [{ externalId: 'x-twitter:1', feedKey: 'https://x.com/example/status/1' }];
    await expect(readExistingXIdentities({ $queryRaw: query } as never, scope, candidates)).resolves.toEqual(['x-twitter:1']);
    const [strings, json, tenantFeed, feedWorkspace, interest, tenantSource, workspace, providerKey] = query.mock.calls[0] as unknown as [TemplateStringsArray, ...string[]];
    expect(strings.join('?')).toContain('source.provider_item_id=candidate."externalId"');
    expect(strings.join('?')).toContain('feed.dedupe_key=candidate."feedKey"');
    expect(strings.join('?')).toContain('feed.source_item_id=source.id');
    expect(JSON.parse(json!)).toEqual(candidates);
    expect([tenantSource, workspace, providerKey, tenantFeed, feedWorkspace, interest]).toEqual([
      scope.tenantId, scope.workspaceId, scope.providerKey, scope.tenantId, scope.workspaceId, scope.interestId,
    ]);
  });

  it('turns a feed upsert into create and never updates an existing feed', async () => {
    const create = jest.fn(async (args: unknown) => args);
    const update = jest.fn();
    const guarded = xInsertOnlyFeedTransaction({ feedItem: { create, update, upsert: jest.fn() } });
    await expect(guarded.feedItem.upsert({ create: { id: 'new' } } as never)).resolves.toEqual({ data: { id: 'new' } });
    expect(create).toHaveBeenCalledWith({ data: { id: 'new' } });
    expect(() => guarded.feedItem.update()).toThrow('refuses existing rows');
    expect(update).not.toHaveBeenCalled();
  });
});
