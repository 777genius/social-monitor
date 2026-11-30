import { randomUUID } from 'node:crypto';
import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import { SourceItem } from '@social-monitor/ingestion/domain';
import { PrismaSourceItemRepository } from '@social-monitor/ingestion/adapters/persistence/prisma/prisma-source-item.repository';
import { PrismaFeedProjectionAdapter } from '@social-monitor/feed/adapters/persistence/prisma/prisma-feed-projection.adapter';
import { capturePostgresFixture } from '@social-monitor/ingestion/adapters/persistence/prisma/article-capture-postgres.spec-support';
import type { PrismaIngestionClient } from '@social-monitor/ingestion/adapters/persistence/prisma/prisma-ingestion-client';
import { readExistingXIdentities, xInsertOnlyFeedTransaction } from './x-historical-missing-only';

const databaseUrl = process.env.INGESTION_CAPTURE_TEST_DATABASE_URL;
const sqlTest = databaseUrl === undefined ? it.skip : it;
const scope = { tenantId: tenantId('10000000-0000-4000-8000-000000000001'),
  workspaceId: workspaceId('20000000-0000-4000-8000-000000000002'),
  interestId: '30000000-0000-4000-8000-000000000003',
  sourceBindingId: '40000000-0000-4000-8000-000000000004', providerKey: 'x-twitter' };
const originalId = '50000000-0000-4000-8000-000000000005';
const candidateId = '60000000-0000-4000-8000-000000000006';
const observed = new Date('2026-11-25T12:00:00.000Z');
const externalId = 'x-twitter:race';
const url = 'https://x.com/example/status/race';

sqlTest('keeps a concurrent source insert and repairs its missing feed without overwriting either', async () => {
  const f = await capturePostgresFixture(databaseUrl!, randomUUID().replaceAll('-', ''));
  try {
    await f.pool.query('ALTER TABLE source_items ADD UNIQUE (tenant_id, workspace_id, provider_key, provider_item_id)');
    await f.pool.query(`CREATE TABLE feed_items (id uuid PRIMARY KEY, tenant_id uuid, workspace_id uuid,
      interest_id uuid, source_item_id uuid, source_binding_id uuid, provider_key text, dedupe_key text,
      canonical_url text, title text, body_preview text, author_handle text, published_at timestamptz,
      observed_at timestamptz, status text, created_at timestamptz DEFAULT now(), provider_metadata jsonb,
      UNIQUE (tenant_id,interest_id,dedupe_key))`);
    let raced = false;
    const base = f.client as PrismaIngestionClient & {
      $transaction: <T>(work: (tx: PrismaIngestionClient) => Promise<T>, options: { isolationLevel: 'Serializable' }) => Promise<T>;
    };
    const client = {
      $transaction: <T>(work: (tx: PrismaIngestionClient) => Promise<T>, options: { isolationLevel: 'Serializable' }) =>
        base.$transaction(async tx => {
          const raw = tx as PrismaIngestionClient & {
            $queryRaw: <R>(query: TemplateStringsArray, ...values: readonly unknown[]) => Promise<R>;
          };
          const findMany = raw.sourceItem.findMany!;
          const sourceItem = {
            ...raw.sourceItem,
            findMany: async (args: Parameters<typeof findMany>[0]) => {
              const rows = await findMany(args);
              if (!raced) {
                raced = true;
                await f.pool.query(`INSERT INTO source_items VALUES ($1,$2,$3,$4,'x-twitter',$5,$6,$7,$8,$9,
                  $10,$10,$10,$10,$10,'old-hash','old-provider',$11)`,
                [originalId, scope.tenantId, scope.workspaceId, scope.sourceBindingId, externalId, url,
                  'Original title', 'Original body', 'original-author', observed, JSON.stringify({ kind: 'x_post', likes: 42 })]);
              }
              return rows;
            },
            create: async ({ data }: { data: Record<string, unknown> }) => {
              try {
                const rows = await raw.$queryRaw<readonly Record<string, unknown>[]>`
                  INSERT INTO source_items (id,tenant_id,workspace_id,source_binding_id,provider_key,provider_item_id,
                    canonical_url,title,body,author_handle,published_at,observed_at,last_observed_at,content_updated_at,
                    created_at,content_hash,provider_content_hash,metadata)
                  VALUES (${data.id}::uuid,${data.tenantId}::uuid,${data.workspaceId}::uuid,${data.sourceBindingId}::uuid,
                    ${data.providerKey},${data.providerItemId},${data.canonicalUrl},${data.title},${data.body},${data.authorHandle},
                    ${data.publishedAt},${data.observedAt},${data.lastObservedAt},${data.contentUpdatedAt},now(),
                    ${data.contentHash},${data.providerContentHash},${JSON.stringify(data.metadata)}::jsonb) RETURNING *`;
                return camel(rows[0]!);
              } catch (error) {
                const code = (error as { code?: string }).code;
                if (code === '23505') throw { code: 'P2002' };
                if (code === '40001') throw { code: 'P2034' };
                throw error;
              }
            },
            update: async () => { throw new Error('retained source was updated'); },
          };
          return work({ ...tx, sourceItem } as unknown as PrismaIngestionClient);
        }, options),
    } as unknown as PrismaIngestionClient;
    const incoming = SourceItem.ingest({ ...scope, id: candidateId, externalId, canonicalUrl: url,
      title: 'Sparse title', body: 'Sparse body', publishedAt: observed,
      ingestedAt: new Date('2026-11-28T00:00:00.000Z'), metadata: { kind: 'x_post' } });
    const saved = await new PrismaSourceItemRepository(client, 'insert-missing').saveBatch({
      tenantId: scope.tenantId, workspaceId: scope.workspaceId, providerKey: scope.providerKey, items: [incoming],
    });
    expect(saved).toMatchObject({ inserted: 0, skippedDuplicates: 1 });
    expect(saved.items[0]).toMatchObject({ sourceItemId: originalId, skipEngagementRefresh: true });
    expect(f.transactionCount()).toBeGreaterThanOrEqual(2);
    expect(await readExistingXIdentities(f.client as never, scope, [{ externalId, feedKey: url }])).toEqual([]);

    const feedTx = {
      feedItem: {
        findFirst: async () => (await f.pool.query("SELECT * FROM feed_items WHERE source_item_id=$1 AND status='VISIBLE'", [originalId])).rows[0] ?? null,
        create: async ({ data }: { data: Record<string, unknown> }) => {
          const result = await f.pool.query(`INSERT INTO feed_items VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,now(),$16) RETURNING *`,
            [data.id,data.tenantId,data.workspaceId,data.interestId,data.sourceItemId,data.sourceBindingId,data.providerKey,
              data.dedupeKey,data.canonicalUrl,data.title,data.bodyPreview,data.authorHandle,data.publishedAt,data.observedAt,
              data.status,JSON.stringify(data.providerMetadata)]);
          return camel(result.rows[0]);
        },
        upsert: async () => { throw new Error('unsafe upsert'); },
        update: async () => { throw new Error('unsafe update'); },
      },
      feedSignalBaselineSample: { deleteMany: async () => ({ count: 0 }), upsert: async () => ({}) },
    };
    const projection = new PrismaFeedProjectionAdapter({ ...feedTx,
      $transaction: async (work: (client: typeof feedTx) => Promise<unknown>) => work(xInsertOnlyFeedTransaction(feedTx)),
    } as never, { generate: randomUUID });
    const project = { ...scope, sourceItems: [saved.items[0]!.persistedItem], snapshots: {
      interestQuerySnapshot: { interestId: scope.interestId, query: 'test' },
      sourceBindingSnapshot: { sourceBindingId: scope.sourceBindingId, providerKey: scope.providerKey,
        sourceQuery: { mode: 'search' as const, query: 'test' } },
      workspaceScopeSnapshot: { tenantId: scope.tenantId, workspaceId: scope.workspaceId },
    } };
    await expect(projection.project(project)).resolves.toMatchObject({ projected: 1 });
    expect(await readExistingXIdentities(f.client as never, scope, [{ externalId, feedKey: url }])).toEqual([externalId]);
    await expect(projection.project(project)).rejects.toThrow('refuses existing rows');
    await f.pool.query("UPDATE feed_items SET status='HIDDEN' WHERE source_item_id=$1", [originalId]);
    expect(await readExistingXIdentities(f.client as never, scope, [{ externalId, feedKey: url }])).toEqual([externalId]);
    await expect(projection.project(project)).rejects.toMatchObject({ code: '23505' });
    const source = (await f.pool.query('SELECT body,author_handle,metadata FROM source_items WHERE id=$1', [originalId])).rows[0];
    const feed = (await f.pool.query('SELECT body_preview,author_handle FROM feed_items WHERE source_item_id=$1', [originalId])).rows[0];
    expect(source).toEqual({ body: 'Original body', author_handle: 'original-author', metadata: { kind: 'x_post', likes: 42 } });
    expect(feed).toEqual({ body_preview: 'Original body', author_handle: 'original-author' });
  } finally { await f.close(); }
}, 20_000);

const camel = (row: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(
  Object.entries(row).map(([key, value]) => [key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()), value]),
);
