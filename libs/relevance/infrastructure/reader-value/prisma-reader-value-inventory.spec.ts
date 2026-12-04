import { PrismaReaderValueInventory } from './prisma-reader-value-inventory';
import type { AssessmentSqlClient, AssessmentSqlTransaction } from './assessment-sql';
import { liveAssessmentScope } from './assessment-sql';
import { classifyReaderValueSourceKind } from '../../domain/reader-value/reader-value-source-kind';
import { ReaderValueInventoryByteCeilingExceeded,
  ReaderValueInventorySnapshotUnavailable,
  ReaderValueInventoryTimeCeilingExceeded, type ReaderValueInventorySnapshot } from
  '../../application/contracts/reader-value-inventory';

const scope = {tenantId:'11111111-1111-4111-8111-111111111111',
  workspaceId:'22222222-2222-4222-8222-222222222222',
  interestId:'44444444-4444-4444-8444-444444444444'};
describe('Prisma reader-value inventory JSON boundary', () => {
  // Regression: PostgreSQL flattened the source join and scanned the whole
  // workspace before every 25-row page, exhausting a weekly snapshot's 110s.
  // Preserve the dependent lookup barrier without moving LIMIT ahead of any
  // live-scope predicate or bypassing the byte preflight/materialization split.
  it('keeps the source lookup dependent on the fully guarded keyset page', async () => {
    let sql = '';
    let parameters: unknown[] = [];
    const tx: AssessmentSqlTransaction = {
      $executeRawUnsafe: async () => 0,
      $queryRawUnsafe: async <T>(query: string, ...values: unknown[]) => {
        sql = query; parameters = values; return [] as T;
      },
    };
    const client: AssessmentSqlClient = { ...tx,
      $transaction: async (operation) => operation(tx) };
    const cursor = { publishedAt: '2026-10-13T12:00:00.000001Z',
      feedItemId: '55555555-5555-4555-8555-555555555555' };
    await new PrismaReaderValueInventory(client).readSnapshot(scope, (snapshot) =>
      snapshot.page('2026-10-12T00:00:00Z', cursor, 25, 1_024,
        '2026-10-19T00:00:00Z'), { includeExpiredSources: true });

    expect(sql).toMatch(/JOIN LATERAL \(SELECT s\.\* FROM source_items s WHERE s\.tenant_id=f\.tenant_id\s+AND s\.workspace_id=f\.workspace_id AND s\.id=f\.source_item_id\s+AND s\.provider_key=f\.provider_key OFFSET 0\) s ON true/u);
    expect(sql).toContain(liveAssessmentScope);
    expect(sql.indexOf(liveAssessmentScope)).toBeLessThan(sql.indexOf('LIMIT $7'));
    expect(sql).toContain("b.status='ENABLED' AND b.deleted_at IS NULL");
    expect(sql).toContain('c.provider_key=f.provider_key');
    expect(sql).toContain("f.status='VISIBLE'");
    expect(sql).toContain('(f.published_at,f.id)>($5::timestamptz,$6::uuid)');
    expect(sql).toContain('f.published_at < $8::timestamptz');
    expect(sql).toContain("($9::boolean OR s.created_at+interval '180 days'>clock_timestamp())");
    expect(sql).toContain('ORDER BY f.published_at,f.id LIMIT $7');
    expect(sql).toContain('octet_length(s.title)+octet_length(s.body)');
    expect(sql).not.toContain('s.title,s.body');
    expect(parameters).toEqual([scope.tenantId, scope.workspaceId, scope.interestId,
      '2026-10-12T00:00:00Z', cursor.publishedAt, cursor.feedItemId, 25,
      '2026-10-19T00:00:00Z', true]);
    await expect(new PrismaReaderValueInventory(client).readSnapshot(scope, (snapshot) =>
      snapshot.page('2026-10-12T00:00:00Z', undefined, 26)))
      .rejects.toThrow('Reader value inventory page limit is 25');
  });

  it.each([null,42,'legacy',[],true])('maps malformed source/feed metadata to unsupported kinds and preserves the next row', async (providerMetadata) => {
    const source = {published_at:'2026-09-10 00:00:00.000001+00',
      observed_at:'2026-09-10 00:00:01.2+00:00',interest_id:'interest',source_item_id:'source',
      provider_key:'rss',canonical_url:'https://example.test/article',title:'Method',body:'Measured results',
      query:'Methods',content_hash:'revision',source_updated_at:'2026-09-09 23:59:59.000001+00:00',
      metadata:{kind:'rss_item'}};
    const rows = [{...source,feed_item_id:'first',provider_metadata:providerMetadata},
      {...source,feed_item_id:'second',metadata:providerMetadata,provider_metadata:{kind:'rss_item'}},
      {...source,feed_item_id:'third',provider_metadata:{kind:'rss_item'},
        engagement_observed_at:'2026-09-10 06:00:00.5+00'}];
    const inventorySql: string[] = [];
    let queryIndex = 0;
    const identities = rows.map((row) => ({feed_item_id:row.feed_item_id,
      source_item_id:row.source_item_id,source_updated_at:row.source_updated_at,
      content_hash:row.content_hash,
      source_bytes:Buffer.byteLength(row.title)+Buffer.byteLength(row.body)}));
    const tx: AssessmentSqlTransaction = {
      $executeRawUnsafe:async () => 0,
      $queryRawUnsafe:async <T>(sql: string) => { inventorySql.push(sql);
        return (queryIndex++ === 0 ? identities : rows) as T; },
    };
    const client: AssessmentSqlClient = {...tx,$transaction:async (operation) => operation(tx)};
    const page = await new PrismaReaderValueInventory(client).page(scope,'2026-09-01T00:00:00Z',undefined,25,
      undefined,'2026-09-11T00:00:00.000000Z');
    expect(page).toHaveLength(3);
    expect(classifyReaderValueSourceKind(page[0]!.source.providerKey,page[0]!.metadata).supported).toBe(false);
    expect(classifyReaderValueSourceKind(page[1]!.source.providerKey,page[1]!.metadata).supported).toBe(false);
    expect(classifyReaderValueSourceKind(page[2]!.source.providerKey,page[2]!.metadata).supported).toBe(true);
    expect(page.map((row) => row.cursor.feedItemId)).toEqual(['first','second','third']);
    expect(page[0]?.cursor.publishedAt).toBe('2026-09-10T00:00:00.000001Z');
    expect(page[0]?.observedAt).toBe('2026-09-10T00:00:01.200000Z');
    expect(page[0]?.sourceUpdatedAt).toBe('2026-09-09T23:59:59.000001Z');
    // The engagement snapshot time is read with the frozen metadata; no snapshot is unknown.
    expect(page.map((row) => row.engagementObservedAt))
      .toEqual([null, null, '2026-09-10T06:00:00.500000Z']);
    expect(inventorySql[1]).toContain('LEFT JOIN source_item_engagement_snapshots e');
    expect(inventorySql[1]).toContain(
      'COALESCE(e.last_observed_at,f.observed_at)::text AS engagement_observed_at');
    expect(inventorySql).toHaveLength(2);
    expect(inventorySql[0]).toContain('octet_length(s.title)+octet_length(s.body)');
    expect(inventorySql[0]).not.toContain('s.title,s.body');
    expect(inventorySql[0]).toContain('f.published_at < $8::timestamptz');
    expect(inventorySql[1]).toContain('jsonb_to_recordset');
    expect(inventorySql[1]).toContain('f.published_at < $8::timestamptz');
    expect(inventorySql[1]).toContain('s.content_updated_at=r.source_updated_at');
    expect(inventorySql.join('\n')).toContain('s.content_updated_at::text AS source_updated_at');
    expect(inventorySql[0]).not.toContain('s.content_updated_at IS NOT NULL');
    expect(inventorySql[1]).toContain('s.content_updated_at IS NOT NULL');
    expect(inventorySql.join('\n')).not.toContain('s.updated_at');
  });

  it('charges Telegram binding projection in the preflight before materialization', async () => {
    const queries: string[] = [];
    const tx: AssessmentSqlTransaction = { $executeRawUnsafe: async () => 0,
      $queryRawUnsafe: async <T>(sql: string) => { queries.push(sql); return [{
        feed_item_id: 'feed', source_item_id: 'source', source_updated_at: '2026-09-09T00:00:00Z',
        content_hash: 'revision', source_bytes: 2048,
      }] as T; } };
    const client: AssessmentSqlClient = { ...tx, $transaction: async operation => operation(tx) };
    await expect(new PrismaReaderValueInventory(client).page(scope, '2026-09-01T00:00:00Z', undefined, 25, 1024))
      .rejects.toBeInstanceOf(ReaderValueInventoryByteCeilingExceeded);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain("CASE WHEN f.provider_key='telegram' THEN octet_length");
    expect(queries[0]).toContain("b.config ? k");
  });
  it('rejects over-ceiling identities before selecting full source bodies', async () => {
    const queries: string[] = [];
    const tx: AssessmentSqlTransaction = {
      $executeRawUnsafe:async () => 0,
      $queryRawUnsafe:async <T>(sql: string) => { queries.push(sql); return [{
        feed_item_id:'first',source_item_id:'source',
        source_updated_at:'2026-09-09 23:59:59+00',content_hash:'revision',
        source_bytes:32 * 1024 * 1024 + 1,
      }] as T; },
    };
    const client: AssessmentSqlClient = {...tx,$transaction:async (operation) => operation(tx)};

    await expect(new PrismaReaderValueInventory(client).page(
      scope,'2026-09-01T00:00:00Z',undefined,25,
    )).rejects.toBeInstanceOf(ReaderValueInventoryByteCeilingExceeded);
    expect(queries).toHaveLength(1);
    expect(queries[0]).not.toContain('s.title,s.body');
  });

  // Regression: retention-expired visible sources in a frozen weekly window
  // used to disappear from preparation and could be published as no signal.
  // Preparation must inspect them so assessment pinning can fail explicitly;
  // ordinary discovery keeps its retention filter.
  it('includes expired visible sources only in preparation snapshots', async () => {
    const reads: Array<{ sql: string; includeExpired: unknown }> = [];
    const tx: AssessmentSqlTransaction = {
      $executeRawUnsafe: async () => 0,
      $queryRawUnsafe: async <T>(sql: string, ...values: unknown[]) => {
        reads.push({ sql, includeExpired: values[8] });
        return [] as T;
      },
    };
    const client: AssessmentSqlClient = { ...tx,
      $transaction: async (operation) => operation(tx) };
    const inventory = new PrismaReaderValueInventory(client);

    await inventory.page(scope, '2026-09-01T00:00:00Z', undefined, 25);
    await inventory.readSnapshot(scope, (snapshot) =>
      snapshot.page('2026-09-01T00:00:00Z', undefined, 25));
    await inventory.readSnapshot(scope, (snapshot) =>
      snapshot.page('2026-09-01T00:00:00Z', undefined, 25),
    { includeExpiredSources: true });

    expect(reads).toHaveLength(3);
    expect(reads.map((read) => read.includeExpired)).toEqual([false, false, true]);
    expect(reads.every((read) => read.sql.includes(
      "($9::boolean OR s.created_at+interval '180 days'>clock_timestamp())")))
      .toBe(true);
  });

  // Regression: the discovery preflight used to filter this row before it
  // could fail, allowing a completed sweep and an incomplete interest Top.
  it('fails discovery and either preparation snapshot on an unversioned visible source', async () => {
    const queries: string[] = [];
    const tx: AssessmentSqlTransaction = {
      $executeRawUnsafe: async () => 0,
      $queryRawUnsafe: async <T>(sql: string) => {
        queries.push(sql);
        return [{ feed_item_id:'first', source_item_id:'source',
          source_updated_at:null, content_hash:'revision', source_bytes:7 }] as T;
      },
    };
    const client: AssessmentSqlClient = { ...tx,
      $transaction: async (operation) => operation(tx) };

    const inventory = new PrismaReaderValueInventory(client);
    await expect(inventory.page(scope, '2026-09-01T00:00:00Z', undefined, 25))
      .rejects.toBeInstanceOf(ReaderValueInventorySnapshotUnavailable);
    await expect(inventory.readSnapshot(scope,
      (snapshot) => snapshot.page('2026-09-01T00:00:00Z', undefined, 25)))
      .rejects.toBeInstanceOf(ReaderValueInventorySnapshotUnavailable);
    await expect(inventory.readSnapshot(scope,
      (snapshot) => snapshot.page('2026-09-01T00:00:00Z', undefined, 25),
      { includeExpiredSources: true })).rejects.toBeInstanceOf(
      ReaderValueInventorySnapshotUnavailable);
    expect(queries).toHaveLength(3);
    expect(queries.every((sql) => !sql.includes('s.content_updated_at IS NOT NULL'))).toBe(true);
  });

  // Regression: the old 10-second snapshot transaction could abort a weekly
  // scan before its measured candidate and source-byte budgets were reached.
  it('reads all preparation pages in one bounded read-only PostgreSQL snapshot', async () => {
    const commands: string[] = [];
    const queries: string[] = [];
    let transactionCount = 0;
    let queryIndex = 0;
    let retainedSnapshot: ReaderValueInventorySnapshot | undefined;
    const source = { feed_item_id:'first',source_binding_id:'binding',
      published_at:'2026-09-10 00:00:00+00',observed_at:'2026-09-10 00:00:01+00',
      interest_id:scope.interestId,source_item_id:'source',provider_key:'rss',
      canonical_url:'https://example.test/article',title:'Method',body:'Measured results',
      query:'Methods',content_hash:'revision',source_updated_at:'2026-09-09 23:59:59+00',
      metadata:{kind:'rss_item'},provider_metadata:{kind:'rss_item'} };
    const identity = { feed_item_id:source.feed_item_id,source_item_id:source.source_item_id,
      source_updated_at:source.source_updated_at,content_hash:source.content_hash,
      source_bytes:Buffer.byteLength(source.title)+Buffer.byteLength(source.body) };
    const tx: AssessmentSqlTransaction = {
      $executeRawUnsafe:async (sql) => { commands.push(sql); return 0; },
      $queryRawUnsafe:async <T>(sql: string) => {
        queries.push(sql);
        return ([ [identity], [source], [] ][queryIndex++] ?? []) as T;
      },
    };
    const client: AssessmentSqlClient = {...tx,$transaction:async (operation, options) => {
      transactionCount += 1;
      expect(options).toEqual({isolationLevel:'Serializable',timeout:120_000,maxWait:5_000});
      return operation(tx);
    }};
    const inventory = new PrismaReaderValueInventory(client);

    const ids = await inventory.readSnapshot(scope, async (snapshot) => {
      retainedSnapshot = snapshot;
      const first = await snapshot.page('2026-09-01T00:00:00Z',undefined,25);
      const second = await snapshot.page('2026-09-01T00:00:00Z',first.at(-1)?.cursor,25);
      return [...first,...second].map((row) => row.cursor.feedItemId);
    });

    expect(ids).toEqual(['first']);
    expect(transactionCount).toBe(1);
    expect(commands).toEqual(["SET TRANSACTION READ ONLY, DEFERRABLE",
      expect.stringContaining("set_config('social_monitor.tenant_id'"),
      "SET LOCAL statement_timeout = '5000ms'", "SET LOCAL lock_timeout = '2000ms'"]);
    expect(queries).toHaveLength(3);
    await expect(retainedSnapshot!.page('2026-09-01T00:00:00Z',undefined,25))
      .rejects.toThrow('Reader value inventory snapshot is closed');
  });

  // Regression: exhausting the bounded snapshot transaction must surface as
  // an explicit preparation time budget result, not an unclassified failure.
  it('classifies a database snapshot timeout', async () => {
    const tx: AssessmentSqlTransaction = {
      $executeRawUnsafe: async () => 0,
      $queryRawUnsafe: async <T>() => [] as T,
    };
    const client: AssessmentSqlClient = { ...tx,
      $transaction: async () => { throw { code: 'P2028' }; } };

    await expect(new PrismaReaderValueInventory(client).readSnapshot(scope,
      async () => [])).rejects.toBeInstanceOf(
      ReaderValueInventoryTimeCeilingExceeded);
  });
});
