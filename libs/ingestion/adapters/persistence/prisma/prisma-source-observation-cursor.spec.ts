import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import type { StageSourceObservationsCommand } from '../../../ports';
import { AesGcmStagedCursorProtector } from '../../security/aes-gcm-staged-cursor-protector';
import { PrismaSourceObservationInbox } from './prisma-source-observation-inbox';

const scope = { tenantId: tenantId('tenant'), workspaceId: workspaceId('workspace'), sourceBindingId: 'binding',
  scanJobId: 'job', providerKey: 'fixture', observedAt: new Date('2026-12-01T00:00:00Z') };
const command: StageSourceObservationsCommand = { ...scope, observations: [], cursorWindow: {
  baseCursor: 'synthetic-old-cursor', nextCursor: 'synthetic-new-cursor' }, fetchEvidence: {
  schemaVersion: 1, returnedItemCount: 0, conversationUnitCount: 0, hasBaseCursor: true,
  hasNextCursor: true, warningCount: 0, telemetryState: 'absent' } };

it('stores protected cursors, accepts exact replay with a new nonce and rejects changed or missing protection', async () => {
  let stored: Record<string, unknown> | undefined;
  const transaction = {
    sourceObservationBatch: {
      createMany: async ({ data }: { data: readonly Record<string, unknown>[] }) => {
        if (stored !== undefined) return { count: 0 };
        stored = { ...data[0]!, sealed: false };
        return { count: 1 };
      },
      findMany: async () => stored === undefined ? [] : [stored],
      updateMany: async () => { stored = { ...stored!, sealed: true }; return { count: 1 }; },
    },
    sourceObservationInbox: { createMany: async () => ({ count: 0 }), findMany: async () => [] },
  };
  const client = { $transaction: async (work: (value: typeof transaction) => Promise<unknown>) => work(transaction) };
  const ids = { generate: () => 'synthetic-id' };
  const protector = new AesGcmStagedCursorProtector('fixture-v1', new Map([['fixture-v1', Buffer.alloc(32, 7)]]));
  const inbox = new PrismaSourceObservationInbox(client, ids, protector);
  await inbox.stage(command);
  expect(JSON.stringify(stored)).not.toContain('synthetic-old-cursor');
  expect(JSON.stringify(stored)).not.toContain('synthetic-new-cursor');
  const first = JSON.stringify(stored);
  await inbox.stage(command);
  expect(JSON.stringify(stored)).toBe(first);
  await expect(inbox.stage({ ...command, cursorWindow: { ...command.cursorWindow, nextCursor: 'changed-cursor' } }))
    .rejects.toThrow('Conflicting staged cursor replay');
  await expect(new PrismaSourceObservationInbox(client, ids).stage(command)).rejects.toThrow('Staged cursor protection unavailable');
  await expect(inbox.stage({ ...command, cursorWindow: undefined })).rejects.toThrow('Conflicting staged cursor replay');
});
