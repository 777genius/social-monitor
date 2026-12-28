import type { Client } from 'pg';
import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import { PrismaScanCursorRepository } from '../../../libs/ingestion/adapters/persistence/prisma/prisma-scan-cursor.repository';
import { SourceCursorRoleRouter } from './source-cursor-role-router';

it('waits for an active cursor query before closing its role and rejects new work', async () => {
  let finish!: (value: null) => void;
  const held = new Promise<null>((resolve) => { finish = resolve; });
  const read = jest.spyOn(PrismaScanCursorRepository.prototype, 'findBySourceBinding').mockReturnValue(held);
  const close = jest.fn(async () => {}), query = jest.fn(async () => ({}));
  const router = new SourceCursorRoleRouter({ query } as unknown as Client, 'unused', 'tenant', 'workspace');
  const roles = (router as unknown as { roles: Map<string, unknown> }).roles;
  roles.set('binding', { name: 'synthetic_role', provider: 'fake-source', closing: false,
    active: new Set(), lease: { client: {}, close } });
  const scope = { tenantId: tenantId('tenant'), workspaceId: workspaceId('workspace'),
    sourceBindingId: 'binding', providerKey: 'fake-source' };
  try {
    const pending = router.findBySourceBinding(scope);
    await Promise.resolve();
    expect(read).toHaveBeenCalledTimes(1);
    const retiring = router.retire('binding');
    await Promise.resolve();
    expect(close).not.toHaveBeenCalled();
    expect(() => router.findBySourceBinding(scope)).toThrow('Synthetic cursor role scope mismatch');
    finish(null);
    await expect(pending).resolves.toBeNull();
    await retiring;
    expect(close).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledTimes(3);
  } finally {
    finish(null);
    read.mockRestore();
  }
});
