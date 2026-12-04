import { tenantId, workspaceId, type JsonObject } from '@social-monitor/shared-kernel';
import type { AssessmentSqlClient, AssessmentSqlTransaction } from './assessment-sql';
import { PrismaReaderValueInventory } from './prisma-reader-value-inventory';
import { ReaderPostCurrentAssessmentIdentityAdapter } from './reader-post-current-assessment-identity.adapter';
import { ConservativeReaderValueInputBuilder } from './reader-value-input-builder';
import { SourceContentSafetyPolicy } from '../../domain/source-content-safety';
import { classifyReaderValueSourceKind } from '../../domain/reader-value/reader-value-source-kind';

const tenant = tenantId('11111111-1111-4111-8111-111111111111');
const workspace = workspaceId('22222222-2222-4222-8222-222222222222');
const scope = { tenantId: tenant, workspaceId: workspace, interestId: 'interest' };
const metadata = { channel: 'example_channel', messageId: '42', nativeContentComplete: true,
  nativeContentIncomplete: false, externalLinks: [] };
const url = 'https://t.me/example_channel/42';
const changes: JsonObject[] = [{ channel: 'other' }, { messageId: '43' }, { nativeContentComplete: false },
  { nativeContentIncomplete: true }, { kind: 'reddit_post' }];

test('inventory binds Telegram source and feed metadata before discovery', async () => {
  const rows = [metadata, ...changes.map(change => ({ ...metadata, ...change })), metadata].map((projection, i) => ({
    feed_item_id: `feed-${i}`, source_item_id: 'source', source_binding_id: 'binding',
    published_at: '2026-09-10 00:00:00+00', observed_at: '2026-09-10 00:00:01+00',
    source_updated_at: '2026-09-09 23:59:59+00', interest_id: 'interest', provider_key: 'telegram',
    canonical_url: url, title: 'Synthetic title', body: 'Synthetic content', query: 'Methods',
    content_hash: 'revision', metadata, provider_metadata: projection, binding_config: { channel: i === changes.length + 1 ? 'other' : 'example_channel' },
  }));
  const ids = rows.map(row => ({ feed_item_id: row.feed_item_id, source_item_id: row.source_item_id,
    source_updated_at: row.source_updated_at, content_hash: row.content_hash,
    source_bytes: Buffer.byteLength(row.title) + Buffer.byteLength(row.body) }));
  let query = 0;
  const tx: AssessmentSqlTransaction = { $executeRawUnsafe: async () => 0,
    $queryRawUnsafe: async <T>() => (query++ === 0 ? ids : rows) as T };
  const db: AssessmentSqlClient = { ...tx, $transaction: async operation => operation(tx) };
  const page = await new PrismaReaderValueInventory(db).page(scope, '2026-09-01T00:00:00Z', undefined, 25);
  expect(page.map(row => classifyReaderValueSourceKind(row.source.providerKey, row.metadata, row.source.canonicalUrl).supported))
    .toEqual([true, false, false, false, false, false, false]);
});

test('current identity binds both metadata records and canonical URL before preparing', () => {
  const adapter = new ReaderPostCurrentAssessmentIdentityAdapter(
    new ConservativeReaderValueInputBuilder(new SourceContentSafetyPolicy()), 'openrouter-systemone');
  const source = { ...scope, sourceItemId: 'source', providerKey: 'telegram', canonicalUrl: url,
    title: 'Synthetic title', body: 'Synthetic content', interest: 'Methods', contentHash: 'revision',
    sourceMetadata: metadata, providerMetadata: metadata, sourceBindingConfig: { channel: 'example_channel' } };
  expect(adapter.prepare(source)).toBeDefined();
  for (const change of changes) {
    expect(adapter.prepare({ ...source, providerMetadata: { ...metadata, ...change } })).toBeUndefined();
    expect(adapter.prepare({ ...source, sourceMetadata: { ...metadata, ...change } })).toBeUndefined();
  }
  expect(adapter.prepare({ ...source, canonicalUrl: 'https://t.me/other/42' })).toBeUndefined();
  const validBindings: JsonObject[] = [{ channel: '@Example_Channel' }, { query: 'EXAMPLE_CHANNEL' },
    { url: 'https://t.me/s/Example_Channel/' },
    { channel: 'example_channel', query: 'EXAMPLE_CHANNEL', url: 'https://t.me/example_channel' }];
  for (const binding of validBindings) {
    expect(adapter.prepare({ ...source, sourceBindingConfig: binding })).toBeDefined();
  }
  const invalidBindings: JsonObject[] = [{}, { channel: 'other' }, { channel: 'example_channel', query: 'other' },
    { url: 'https://other.example/example_channel' }, { channel: 'joinchat' }, { channel: 42 },
    { channel: 'example_channel', query: null }, { channel: 'example_channel', url: null },
    { channel: null, query: 'example_channel' }, { channel: 'example_channel', query: 'other', url: 'https://t.me/example_channel' }];
  for (const binding of invalidBindings) {
    expect(adapter.prepare({ ...source, sourceBindingConfig: binding })).toBeUndefined();
  }
  expect(adapter.prepare({ ...source, sourceBindingConfig: undefined })).toBeUndefined();
});
