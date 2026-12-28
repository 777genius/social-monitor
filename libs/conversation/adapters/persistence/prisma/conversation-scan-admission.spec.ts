import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import type { PrismaConversationClient } from '@social-monitor/platform-persistence/prisma-conversation-client';
import { ConversationUnitProjectionAdapter } from '../../ingestion/conversation-unit-projection.adapter';
import { PrismaConversationUnitRepository } from './prisma-conversation-unit.repository';

const scope = { tenantId: tenantId('11111111-1111-4111-8111-111111111111'),
  workspaceId: workspaceId('22222222-2222-4222-8222-222222222222') };
const scan = { scanJobId: '33333333-3333-4333-8333-333333333333', admissionId: '44444444-4444-4444-8444-444444444444' };
const command = { ...scope, interestId: 'interest', sourceBindingId: 'binding', providerKey: 'reddit', scan,
  observedAt: new Date('2026-12-05T12:00:00Z'), projectedFeedItems: [{ sourceItemId: 'source',
    sourceExternalId: 'post', feedItemId: 'feed' }], conversationUnits: [{ rootExternalId: 'post',
    rootProviderItemId: 'post', providerUnitId: 'comment', canonicalUrl: 'https://example.test/comment',
    body: 'Synthetic comment', publishedAt: new Date('2026-12-05T11:00:00Z'), threadExternalId: 'post',
    depth: 0, role: 'top_level_comment' as const, metadata: { kind: 'reddit_comment', subreddit: 'example', score: 2 } }] };

function fixture(admitted: boolean) {
  const unit = jest.fn(async (args: { create: Record<string, unknown> }) => args.create);
  const baseline = jest.fn(async () => ({}));
  const query = jest.fn(async () => admitted ? [{ id: scan.admissionId }] : []);
  const transaction = { $queryRaw: query, conversationUnit: { upsert: unit },
    conversationSignalBaselineSample: { upsert: baseline } };
  const execute = jest.fn(async (operation: (value: unknown) => Promise<unknown>) => operation(transaction));
  const rootWrite = jest.fn(() => { throw new Error('Write escaped the transaction'); });
  const client = { conversationUnit: { upsert: rootWrite }, conversationSignalBaselineSample: { upsert: rootWrite },
    $transaction: execute } as unknown as PrismaConversationClient;
  let next = 0;
  const ids = { generate: () => `synthetic-${++next}` };
  return { projection: new ConversationUnitProjectionAdapter(new PrismaConversationUnitRepository(client, ids), ids),
    query, unit, baseline, execute, rootWrite };
}

it('rejects a revoked admission before conversation or baseline writes', async () => {
  const f = fixture(false);
  await expect(f.projection.project(command)).rejects.toThrow('Scan conversation admission unavailable');
  expect(f.query).toHaveBeenCalledTimes(1);
  expect(f.unit).not.toHaveBeenCalled();
  expect(f.baseline).not.toHaveBeenCalled();
});

it('writes admitted conversation and baseline within the same transaction', async () => {
  const f = fixture(true);
  await expect(f.projection.project(command)).resolves.toMatchObject({ projected: 1 });
  expect(f.execute).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'Serializable' });
  expect(f.query).toHaveBeenCalledWith(expect.anything(), scan.admissionId, scope.tenantId, scope.workspaceId,
    command.sourceBindingId, command.providerKey, scan.scanJobId);
  expect(f.unit).toHaveBeenCalledTimes(1);
  expect(f.baseline).toHaveBeenCalledTimes(1);
  expect(f.rootWrite).not.toHaveBeenCalled();
});

it('checks admission again before each later conversation unit', async () => {
  const f = fixture(true);
  f.query.mockResolvedValueOnce([{ id: scan.admissionId }]).mockResolvedValueOnce([]);
  await expect(f.projection.project({ ...command, conversationUnits: [command.conversationUnits[0]!,
    { ...command.conversationUnits[0]!, providerUnitId: 'second-comment' }] }))
    .rejects.toThrow('Scan conversation admission unavailable');
  expect(f.execute).toHaveBeenCalledTimes(2);
  expect(f.unit).toHaveBeenCalledTimes(1);
  expect(f.baseline).toHaveBeenCalledTimes(1);
});

it('fails closed when an admitted write has no transaction', async () => {
  const unit = jest.fn();
  const client = { conversationUnit: { upsert: unit } } as unknown as PrismaConversationClient;
  const ids = { generate: () => 'synthetic' };
  const projection = new ConversationUnitProjectionAdapter(new PrismaConversationUnitRepository(client, ids), ids);
  await expect(projection.project(command)).rejects.toThrow('Scan conversation requires an admitted transaction');
  expect(unit).not.toHaveBeenCalled();
});

it('does not treat a scan admission as archive-write authority', async () => {
  const f = fixture(true);
  await expect(f.projection.projectArchiveInsertOnly(command))
    .rejects.toThrow('Scan admission cannot authorize archive projection');
  expect(f.execute).not.toHaveBeenCalled();
  expect(f.unit).not.toHaveBeenCalled();
  const ids = { generate: () => 'synthetic' };
  const repository = PrismaConversationUnitRepository.forArchiveTransaction({} as PrismaConversationClient, ids);
  await expect(repository.saveArchiveCommentsInsertOnly({ ...scope, units: [],
    scan: { ...scan, sourceBindingId: command.sourceBindingId, providerKey: command.providerKey } }))
    .rejects.toThrow('Scan admission cannot authorize archive writes');
});
