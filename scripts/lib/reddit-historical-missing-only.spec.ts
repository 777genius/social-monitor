import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import type { FetchSourceItemsCommand, FetchedSourceItem, SourceFetcherPort } from '@social-monitor/ingestion/ports';
import { RedditHistoricalMissingOnlyFetcher, readExistingRedditIdentities } from './reddit-historical-missing-only';

const scope = { tenantId: tenantId('00000000-0000-7000-8000-000000000001'),
  workspaceId: workspaceId('00000000-0000-7000-8000-000000000002'),
  interestId: '00000000-0000-7000-8000-000000000003', sourceBindingId: '00000000-0000-7000-8000-000000000004', providerKey: 'reddit' };
const command: FetchSourceItemsCommand = { ...scope, scanJobId: 'scan', correlationId: 'test', sourceQuery: { mode: 'search', query: 'example' } };
const item = (id: string): FetchedSourceItem => ({ externalId: `reddit:${id}`, canonicalUrl: `https://reddit.com/r/example/${id}`,
  title: 'fixture', body: 'fixture', publishedAt: new Date('2026-12-19T12:00:00Z') });

it('suppresses existing feed identities and never returns a live cursor', async () => {
  const delegate: SourceFetcherPort = { fetch: async () => ({ items: [item('1'), item('2')], nextCursor: 'cursor' }) };
  const lookup = jest.fn(async () => ['reddit:1']);
  const fetcher = new RedditHistoricalMissingOnlyFetcher(delegate, [scope], lookup);
  const result = await fetcher.fetch(command);
  expect(result.items.map(i => i.externalId)).toEqual(['reddit:2']);
  expect(result).not.toHaveProperty('nextCursor');
  expect(fetcher.skippedByScan.get('scan')).toBe(1);
});

it('fails closed on scope, identity, lookup and conversation violations', async () => {
  const delegate: SourceFetcherPort = { fetch: async () => ({ items: [item('1')] }) };
  const fetcher = new RedditHistoricalMissingOnlyFetcher(delegate, [scope], async () => ['unknown']);
  await expect(fetcher.fetch({ ...command, providerKey: 'x-twitter' })).rejects.toThrow('scoped binding');
  await expect(fetcher.fetch(command)).rejects.toThrow('unrequested identity');
  await expect(new RedditHistoricalMissingOnlyFetcher(delegate, [scope, scope], async () => []).fetch(command)).rejects.toThrow('scoped binding');
  const duplicate = { fetch: async () => ({ items: [item('1'), item('1')] }) };
  await expect(new RedditHistoricalMissingOnlyFetcher(duplicate, [scope], async () => []).fetch(command)).rejects.toThrow('duplicate identities');
  const comments = { fetch: async () => ({ items: [], conversationUnits: [{ rootExternalId: 'reddit:1' }] }) };
  await expect(new RedditHistoricalMissingOnlyFetcher(comments as unknown as SourceFetcherPort, [scope], async () => []).fetch(command)).rejects.toThrow('conversation mutations');
});

it('uses bound parameters for feed identity and linked source checks', async () => {
  const candidate = { externalId: 'reddit:1', feedKey: 'key', canonicalUrl: 'https://reddit.com/r/example/1', publishedAt: '2026-12-19T12:00:00.000Z' };
  const query = jest.fn(async () => [{ external_id: 'reddit:1', exact_present: true, conflicting_feed: false, mismatched_existing: false }]);
  await expect(readExistingRedditIdentities({ $queryRaw: query } as never, scope, [candidate])).resolves.toEqual(['reddit:1']);
  const [sql, ...values] = query.mock.calls[0] as unknown as [TemplateStringsArray, ...unknown[]];
  expect(sql.join('?')).toContain('source_items');
  expect(sql.join('?')).toContain('feed_items');
  expect(JSON.parse(values.at(-1) as string)).toEqual([candidate]);
  await expect(readExistingRedditIdentities({ $queryRaw: query } as never, { ...scope, providerKey: 'x-twitter' }, []))
    .rejects.toThrow('Reddit scope');
});

it('refuses a feed dedupe collision with a different source instead of hiding the Reddit item', async () => {
  const query = jest.fn(async () => [{ external_id: 'reddit:1', exact_present: false, conflicting_feed: true, mismatched_existing: false }]);
  await expect(readExistingRedditIdentities({ $queryRaw: query } as never, scope, [{ externalId: 'reddit:1', feedKey: 'key', canonicalUrl: 'https://reddit.com/r/example/1', publishedAt: '2026-12-19T12:00:00.000Z' }]))
    .rejects.toThrow('feed identity conflicts');
});
