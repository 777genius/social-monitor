import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import { ExperimentalStagedBatchProjector } from './experimental-staged-batch-projector';

const scope = { tenantId: tenantId('tenant'), workspaceId: workspaceId('workspace'), sourceBindingId: 'binding',
  providerKey: 'reddit', scanJobId: 'job' };
const item = (externalId: string) => ({ externalId, canonicalUrl: 'https://example.test', title: 'Synthetic',
  body: 'Synthetic', publishedAt: '2026-12-01T00:00:00Z' });
const progress = { state: 'pending' as const, total: 3, referenced: 1, fetchEvidenceState: 'reported' as const,
  conversationUnitCount: 0, fetchAssessment: 'unproven' as const };

it('continues after an item failure without claiming scan completion', async () => {
  const reader = { read: jest.fn(async () => [item('c'), item('a'), item('b')]) };
  const project = jest.fn(async (request: typeof scope & { externalId: string }) => {
    if (request.externalId === 'a') throw new Error('synthetic');
  });
  const check = jest.fn(async () => progress);
  const batch = new ExperimentalStagedBatchProjector({ reader, itemProjector: { project }, progress: { check } });
  await expect(batch.project(scope, 2)).resolves.toEqual({ attempted: 2, failed: 1, nextAfter: 'b', progress });
  expect(project.mock.calls.map(([arg]) => arg.externalId)).toEqual(['a', 'b']);
  expect(check).toHaveBeenCalledWith(scope);
  await expect(batch.project(scope, 2, 'b')).resolves.toEqual({ attempted: 1, failed: 0, progress });
  expect(project.mock.calls.map(([arg]) => arg.externalId)).toEqual(['a', 'b', 'c']);
  await expect(batch.project(scope, 2, 'missing')).rejects.toThrow('continuation');
});

it('rejects invalid bounds, duplicate identities and inconsistent progress', async () => {
  const project = jest.fn(async () => {});
  const reader = { read: jest.fn(async () => [item('same'), item('same')]) };
  const batch = new ExperimentalStagedBatchProjector({ reader, itemProjector: { project }, progress: { check: async () => progress } });
  await expect(batch.project(scope, 0)).rejects.toThrow('limit');
  await expect(batch.project(scope, 101)).rejects.toThrow('limit');
  await expect(batch.project(scope, 2)).rejects.toThrow('identities');
  expect(project).not.toHaveBeenCalled();
  reader.read.mockResolvedValueOnce([item('only')]);
  await expect(batch.project(scope, 2)).rejects.toThrow('progress changed');
});
