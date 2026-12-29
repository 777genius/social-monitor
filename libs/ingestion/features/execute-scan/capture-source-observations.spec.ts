import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import { createSourceBinding } from '../../domain';
import type { ExecuteScanCommand } from './execute-scan.command';
import type { ScanLease, StageSourceObservationsCommand } from '../../ports';
import { captureSourceObservations } from './capture-source-observations';

const command: ExecuteScanCommand = { tenantId: tenantId('tenant'), workspaceId: workspaceId('workspace'),
  scanJobId: 'scan', interestId: 'interest', sourceBindingId: 'source', scanPolicyId: 'policy', providerKey: 'reddit',
  sourceQuery: { mode: 'search', query: 'test' }, correlationId: 'correlation', causationId: 'causation' };
const binding = createSourceBinding(command);
const now = new Date('2026-12-29T12:00:00Z');
const lease: ScanLease = { tenantId: command.tenantId, workspaceId: command.workspaceId, scanJobId: command.scanJobId,
  sourceBindingId: command.sourceBindingId, sourceAdmissionId: 'admission', workerId: 'worker', fencingToken: 'fence',
  leasedAt: now, expiresAt: new Date('2026-12-29T12:01:00Z') };
const fixture = (scope = command) => {
  const stage = jest.fn(async (value: StageSourceObservationsCommand) => { void value; });
  const findBySourceBinding = jest.fn(async () => ({ tenantId: scope.tenantId, workspaceId: scope.workspaceId,
    sourceBindingId: scope.sourceBindingId, providerKey: scope.providerKey, cursor: 'base', committedAt: now }));
  const fetch = jest.fn(async () => ({ items: [{ externalId: 'post', canonicalUrl: 'https://example.test/post',
    title: 'Synthetic', body: 'Synthetic', publishedAt: now }], nextCursor: 'next' }));
  return { stage, findBySourceBinding, fetch, dependencies: { inbox: { stage }, cursors: { findBySourceBinding },
    fetcher: { fetch }, now: () => now } };
};

it('stages the fetch with scoped cursor and attempt context without committing a scan', async () => {
  const f = fixture();
  await expect(captureSourceObservations(command, binding, lease, now, f.dependencies))
    .resolves.toEqual({ state: 'staged', fetched: 1 });
  expect(f.findBySourceBinding).toHaveBeenCalledWith(expect.objectContaining({ scan: { scanJobId: 'scan', admissionId: 'admission' } }));
  expect(f.fetch).toHaveBeenCalledWith(expect.objectContaining({ cursor: 'base', sourceBindingId: 'source' }));
  expect(f.stage).toHaveBeenCalledWith(expect.objectContaining({ cursorWindow: { baseCursor: 'base', nextCursor: 'next' },
    projectionContextDigest: expect.any(String), fetchEvidence: expect.objectContaining({ returnedItemCount: 1 }),
    observations: [expect.objectContaining({ externalId: 'post' })] }));
});

it('rejects absent or mismatched admission before fetching', async () => {
  const f = fixture();
  await expect(captureSourceObservations(command, binding, { ...lease, sourceAdmissionId: undefined }, now, f.dependencies)).rejects.toThrow();
  await expect(captureSourceObservations(command, binding, { ...lease, sourceBindingId: 'other' }, now, f.dependencies)).rejects.toThrow();
  expect(f.fetch).not.toHaveBeenCalled();
  expect(f.stage).not.toHaveBeenCalled();
});

it('rejects a lease that expires during fetch without staging', async () => {
  const f = fixture();
  const clock = jest.fn().mockReturnValueOnce(now).mockReturnValue(lease.expiresAt);
  await expect(captureSourceObservations(command, binding, lease, now, { ...f.dependencies, now: clock })).rejects.toThrow('expired');
  expect(f.fetch).toHaveBeenCalledTimes(1);
  expect(f.stage).not.toHaveBeenCalled();
});

it('does not stage or advance a cursor when conversation units cannot be preserved', async () => {
  const f = fixture();
  const fetcher = { fetch: async () => ({ items: [], nextCursor: 'next', conversationUnits: [{} as never] }) };
  await expect(captureSourceObservations(command, binding, lease, now, { ...f.dependencies, fetcher })).rejects.toThrow('conversation');
  expect(f.stage).not.toHaveBeenCalled();
});

it('stages a healthy source while a different fetch is blocked', async () => {
  const held = fixture();
  const other = { ...command, providerKey: 'hacker-news', sourceBindingId: 'other', scanJobId: 'other-scan' };
  const healthy = fixture(other);
  const otherBinding = createSourceBinding(other);
  const otherLease = { ...lease, sourceBindingId: other.sourceBindingId, scanJobId: other.scanJobId,
    sourceAdmissionId: 'other-admission' };
  let unblock!: () => void;
  const wait = new Promise<void>(resolve => { unblock = resolve; });
  const stuckFetcher = { fetch: async () => { await wait; throw new Error('synthetic provider failure'); } };
  const first = captureSourceObservations(command, binding, lease, now, { ...held.dependencies, fetcher: stuckFetcher })
    .then(() => 'unexpected success', () => 'failed');
  try {
    await expect(captureSourceObservations(other, otherBinding, otherLease, now, healthy.dependencies))
      .resolves.toEqual({ state: 'staged', fetched: 1 });
    expect(healthy.stage).toHaveBeenCalledWith(expect.objectContaining({ sourceBindingId: 'other' }));
    expect(held.stage).not.toHaveBeenCalled();
  } finally { unblock(); await first; }
});
