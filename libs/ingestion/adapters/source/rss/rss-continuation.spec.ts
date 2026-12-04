import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import type { SourceRuntimeConfig } from '../../../ports';
import type { guardedContentGet } from '../../http/guarded-content-http';
import { HttpRssClient } from './http-rss-client';
import { RssSourceProvider } from './rss-source.provider';
import { decodeCursor, decodeMultiFeedCursor } from './rss-cursor-and-config';
import { maximumRssCursorBytes, maximumRssSeenItems } from './rss-feed-continuation';

const primary = 'https://example.test/feed';
const secondary = 'https://example.test/other';
const item = (id: string, hour = 12, dated = true): string =>
  '<item><guid>' + id + '</guid><title>TEST ' + id + '</title><link>https://example.test/' +
  id + '</link>' + (dated ? '<pubDate>Thu, 03 Dec 2026 ' + String(hour).padStart(2, '0') +
  ':00:00 GMT</pubDate>' : '') + '</item>';
const rss = (...items: string[]): string => '<rss><channel>' + items.join('') + '</channel></rss>';
const atom = (...ids: string[]): string => '<feed xmlns="http://www.w3.org/2005/Atom">' +
  ids.map(id => '<entry><id>' + id + '</id><title>TEST</title><link href="https://example.test/' + id +
    '"/><published>2026-12-03T12:00:00Z</published></entry>').join('') + '</feed>';

function fixture(documents: Record<string, string>, validators: boolean | (() => string) = true) {
  const get = jest.fn(async (input: Parameters<typeof guardedContentGet>[0]) => {
    const etag = typeof validators === 'function' ? validators() : validators ? '"TEST"' : undefined;
    const notModified = etag !== undefined && input.headers?.['if-none-match'] === etag;
    return { status: notModified ? 304 : 200,
      headers: new Headers(etag === undefined ? {} : { etag }),
      finalUrl: input.url, body: notModified ? '' : documents[input.url] ?? rss() };
  });
  const provider = new RssSourceProvider(new HttpRssClient(1000, get));
  const scan = (cursor?: string, config: SourceRuntimeConfig = {}) => {
    const context = { tenantId: tenantId('TEST-tenant'), workspaceId: workspaceId('TEST-workspace'),
      sourceBindingId: 'TEST-binding', scanJobId: 'TEST-scan', correlationId: 'TEST-correlation',
      config: { maxItems: 1, ...config } };
    const plan = provider.planScan({ mode: 'url', query: primary }, context);
    return provider.scan({ ...plan, cursor }, context);
  };
  return { scan, get };
}

describe('RSS bounded continuation', () => {
  it.each([rss(item('a'), item('b')), atom('a', 'b')])('drains RSS/Atom before 304', async body => {
    const f = fixture({ [primary]: body });
    const first = await f.scan();
    expect(first.items.map(value => value.externalId)).toEqual(['a']);
    expect(first.collection).toEqual({ complete: false, backfillPending: true });
    expect(JSON.parse(first.nextCursor!)).not.toHaveProperty('etag');
    expect(first.nextCursor).not.toContain('TEST a');
    const second = await f.scan(first.nextCursor);
    expect(second.items.map(value => value.externalId)).toEqual(['b']);
    expect(f.get.mock.calls[1]?.[0].headers).not.toHaveProperty('if-none-match');
    const last = await f.scan(second.nextCursor);
    expect(last.items).toEqual([]);
    expect(f.get.mock.calls[2]?.[0].headers?.['if-none-match']).toBe('"TEST"');
  });

  it.each([true, false])('preserves globally deferred feeds (validators=%s)', async validators => {
    const f = fixture({ [primary]: rss(item('newer', 13)), [secondary]: rss(item('older', 12)) }, validators);
    const config = { extraFeedUrls: [secondary] };
    const first = await f.scan(undefined, config);
    const second = await f.scan(first.nextCursor, config);
    expect([...first.items, ...second.items].map(value => value.externalId)).toEqual(['newer', 'older']);
    expect(first.collection?.backfillPending).toBe(true);
    expect(second.collection?.backfillPending).not.toBe(true);
  });

  it('prunes retired feeds at the fanout limit while retaining a failed active checkpoint', async () => {
    const extras = Array.from({ length: 35 }, (_, index) => 'https://example.test/extra-' + index);
    const flaky = extras[0]!;
    const retired = extras[34]!;
    const replacement = 'https://example.test/replacement';
    const documents = { ...Object.fromEntries(extras.map(url => [url, rss()])),
      [primary]: rss(item('a'), item('b'), item('c')),
      [flaky]: rss(item('other-a', 11), item('other-b', 11)), [replacement]: rss() };
    const f = fixture(documents);
    const first = await f.scan(undefined, { extraFeedUrls: extras });
    const activeCheckpoint = decodeMultiFeedCursor(first.nextCursor).get(flaky);
    expect(activeCheckpoint?.continuation).toBeDefined();

    const read = f.get.getMockImplementation()!;
    let failActiveFeed = true;
    f.get.mockImplementation(async input => {
      if (failActiveFeed && input.url === flaky) throw new Error('TEST temporary feed failure');
      return read(input);
    });
    const config = { extraFeedUrls: [...extras.slice(0, 34), replacement] };
    const second = await f.scan(first.nextCursor, config);
    const afterRetarget = decodeMultiFeedCursor(second.nextCursor);
    expect(afterRetarget.size).toBe(36);
    expect(afterRetarget.has(retired)).toBe(false);
    expect(afterRetarget.has(replacement)).toBe(true);
    expect(afterRetarget.get(flaky)).toEqual(activeCheckpoint);

    failActiveFeed = false;
    const ids = [...first.items, ...second.items].map(value => value.externalId);
    let cursor = second.nextCursor;
    for (let pass = 0; pass < 3; pass += 1) {
      const result = await f.scan(cursor, config);
      ids.push(...result.items.map(value => value.externalId));
      cursor = result.nextCursor;
    }
    expect(ids).toEqual(['a', 'b', 'c', 'other-a', 'other-b']);
    expect(decodeMultiFeedCursor(cursor).size).toBe(36);
  });

  it('keeps the full-document age cutoff across feeds and passes', async () => {
    const f = fixture({ [primary]: rss(item('newest', 20)),
      [secondary]: rss(item('eligible-a', 19), item('eligible-b', 18), item('too-old', 17)) });
    const config = { extraFeedUrls: [secondary], maxItemAgeHours: 2 };
    const ids: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 4; i += 1) {
      const result = await f.scan(cursor, config);
      cursor = result.nextCursor;
      ids.push(...result.items.map(value => value.externalId));
    }
    expect(ids).toEqual(['newest', 'eligible-a', 'eligible-b']);
  });

  it('consumes undated and duplicate entries without starving valid suffixes', async () => {
    const f = fixture({ [primary]: rss(item('undated', 12, false), item('a'), item('a'), item('b')) });
    const first = await f.scan();
    expect(first.items).toEqual([]);
    expect(first.collection?.backfillPending).toBe(true);
    const second = await f.scan(first.nextCursor);
    const third = await f.scan(second.nextCursor);
    expect([...second.items, ...third.items].map(value => value.externalId)).toEqual(['a', 'b']);
  });

  it('uses identity instead of offset after reorder and reports a changed set honestly', async () => {
    const documents = { [primary]: rss(item('a'), item('b'), item('c')) };
    const f = fixture(documents);
    const first = await f.scan();
    documents[primary] = rss(item('c'), item('a'), item('b'));
    const reordered = await f.scan(first.nextCursor);
    expect(reordered.items.map(value => value.externalId)).toEqual(['c']);
    expect(reordered.warnings).not.toContain('RSS coverage is unknown after changed or skipped entries.');
    documents[primary] = rss(item('new'), item('b'), item('a'), item('c'));
    const inserted = await f.scan(reordered.nextCursor);
    const final = await f.scan(inserted.nextCursor);
    expect([...first.items, ...reordered.items, ...inserted.items, ...final.items]
      .map(value => value.externalId)).toEqual(['a', 'c', 'new', 'b']);
    expect(final.collection).toEqual({ complete: false, backfillPending: false });
    expect(final.warnings).toContain('RSS coverage is unknown after changed or skipped entries.');
    expect((await f.scan(final.nextCursor)).collection?.complete).toBe(false);
  });

  it('delivers an edited consumed GUID before accepting the changed document validator', async () => {
    const documents = { [primary]: rss(item('a'), item('b')) };
    let etag = '"before-edit"';
    const f = fixture(documents, () => etag);
    const first = await f.scan();
    expect(first.items[0]?.title).toBe('TEST a');

    documents[primary] = rss(item('a').replace('TEST a', 'TEST corrected a'), item('b'));
    etag = '"after-edit"';
    const edited = await f.scan(first.nextCursor);
    expect(edited.items.map(value => [value.externalId, value.title])).toEqual([['a', 'TEST corrected a']]);
    expect(JSON.parse(edited.nextCursor!)).not.toHaveProperty('etag');

    const drained = await f.scan(edited.nextCursor);
    expect(drained.items.map(value => value.externalId)).toEqual(['b']);
    expect(drained.collection).toEqual({ complete: false, backfillPending: false });
    const cached = await f.scan(drained.nextCursor);
    expect(cached.items).toEqual([]);
    expect(f.get.mock.calls[3]?.[0].headers?.['if-none-match']).toBe('"after-edit"');
    expect(cached.collection?.complete).toBe(false);
  });

  it('deduplicates conflicting revisions of one GUID within each document', async () => {
    const f = fixture({ [primary]: rss(item('a'), item('a').replace('TEST a', 'TEST duplicate revision'), item('b')) });
    const first = await f.scan();
    const second = await f.scan(first.nextCursor);
    expect([...first.items, ...second.items].map(value => value.externalId)).toEqual(['a', 'b']);
    expect(first.items[0]?.title).toBe('TEST a');
    expect(second.collection?.backfillPending).not.toBe(true);
  });

  it.each([
    { name: 'parser rejection, single feed', skipped: '<item/>', multi: false },
    { name: 'undated entry, single feed', skipped: item('undated', 12, false), multi: false },
    { name: 'parser rejection, multiple feeds', skipped: '<item/>', multi: true },
    { name: 'undated entry, multiple feeds', skipped: item('undated', 12, false), multi: true },
  ])('retains incomplete evidence after draining and 304: $name', async ({ skipped, multi }) => {
    const f = fixture({ [primary]: rss(skipped, item('valid')), [secondary]: rss(item('other', 11)) });
    const config: SourceRuntimeConfig = multi ? { extraFeedUrls: [secondary] } : {};
    let result = await f.scan(undefined, config);
    for (let pass = 0; pass < 3 && result.collection?.backfillPending; pass += 1) {
      result = await f.scan(result.nextCursor, config);
    }
    expect(result.collection).toEqual({ complete: false, backfillPending: false });
    const cursor = multi ? decodeMultiFeedCursor(result.nextCursor).get(primary) : decodeCursor(result.nextCursor);
    expect(cursor?.coverageUnknown).toBe(true);

    const cached = await f.scan(result.nextCursor, config);
    expect(cached.items).toEqual([]);
    expect(cached.collection).toEqual({ complete: false, backfillPending: false });
    for (const [input] of f.get.mock.calls.slice(multi ? -2 : -1)) {
      expect(input.headers?.['if-none-match']).toBe('"TEST"');
    }
  });

  it('retains evidence of entries disappearing before they could be delivered', async () => {
    const documents = { [primary]: rss(item('a'), item('removed')) };
    const f = fixture(documents);
    const first = await f.scan();
    documents[primary] = rss(item('a'));
    const second = await f.scan(first.nextCursor);
    expect(second.items).toEqual([]);
    expect(second.collection).toEqual({ complete: false, backfillPending: false });
  });

  it('keeps legacy validators compatible and recovers malformed cursors by replay', async () => {
    const f = fixture({ [primary]: rss(item('a'), item('b')) });
    const legacy = await f.scan(JSON.stringify({ etag: '"TEST"' }));
    expect(legacy.items).toEqual([]);
    expect(f.get.mock.calls[0]?.[0].headers?.['if-none-match']).toBe('"TEST"');
    for (const cursor of ['{', 'null', '[]', 'x'.repeat(maximumRssCursorBytes + 1),
      JSON.stringify({ etag: '"TEST"', continuation: { seen: ['untrusted'] } })]) {
      const result = await f.scan(cursor);
      expect(result.items.map(value => value.externalId)).toEqual(['a']);
      expect(JSON.parse(result.nextCursor!)).not.toHaveProperty('etag');
    }
    expect(decodeMultiFeedCursor('null').size).toBe(0);
  });

  it('bounds seen identities and never accepts their malformed validator', () => {
    const continuation = { scope: 'a'.repeat(64), snapshot: 'b'.repeat(64),
      seen: Array.from({ length: maximumRssSeenItems + 1 }, (_, index) => index.toString(16).padStart(64, '0')) };
    expect(decodeCursor(JSON.stringify({ etag: '"TEST"', continuation }))).toEqual({ coverageUnknown: true });
  });

  it('refuses an unbounded feed fanout before network activity', async () => {
    const f = fixture({ [primary]: rss() });
    await expect(f.scan(undefined, { extraFeedUrls: Array.from({ length: 36 },
      (_, index) => 'https://example.test/extra-' + index) })).rejects.toThrow('Feed URL count');
    expect(f.get).not.toHaveBeenCalled();
  });

  it('refuses an unsolicited 304 during continuation', async () => {
    const f = fixture({ [primary]: rss(item('a'), item('b')) });
    const first = await f.scan();
    f.get.mockImplementationOnce(async input => ({ status: 304, headers: new Headers(),
      finalUrl: input.url, body: '' }));
    await expect(f.scan(first.nextCursor)).rejects.toThrow('unexpected HTTP 304');
  });
});
