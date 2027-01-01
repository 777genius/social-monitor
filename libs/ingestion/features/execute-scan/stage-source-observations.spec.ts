import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import type { SourceObservationInboxPort, StageSourceObservationsCommand } from '../../ports';
import { stageSourceObservations } from './stage-source-observations';

describe('stageSourceObservations', () => {
  it('persists only the sanitized observation fields and does not pass through fetch-only properties', async () => {
    const stage = jest.fn(async (command: StageSourceObservationsCommand) => { void command; });
    const inbox: SourceObservationInboxPort = { stage };
    const fixtureSecret = 'fixture-secret-value';
    const item = { externalId: 'synthetic-1', canonicalUrl: `https://example.test/post?token=${fixtureSecret}`,
      title: `Post token=${fixtureSecret}`, body: 'Synthetic body', publishedAt: new Date('2026-01-01T00:00:00Z'),
      metadata: { accessToken: fixtureSecret, nested: { url: `https://example.test/article?token=${fixtureSecret}` } },
      fetchOnlyValue: fixtureSecret };
    await stageSourceObservations(inbox, { tenantId: tenantId('tenant'), workspaceId: workspaceId('workspace'),
      sourceBindingId: 'source', scanJobId: 'job', providerKey: 'fixture', observedAt: new Date('2026-01-02T00:00:00Z'),
      items: [item] });
    expect(stage).toHaveBeenCalledTimes(1);
    const stored = stage.mock.calls[0]![0].observations[0]!;
    expect(stored.publishedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(stored).not.toHaveProperty('fetchOnlyValue');
    expect(JSON.stringify(stored)).not.toContain(fixtureSecret);
  });

  it('does not stage an item whose publication time is invalid', async () => {
    const stage = jest.fn(async () => {});
    await expect(stageSourceObservations({ stage }, { tenantId: tenantId('tenant'), workspaceId: workspaceId('workspace'),
      sourceBindingId: 'source', scanJobId: 'job', providerKey: 'fixture', observedAt: new Date(),
      items: [{ externalId: 'id', canonicalUrl: 'https://example.test/', title: 'Fixture', body: '', publishedAt: new Date(NaN) }],
    })).rejects.toThrow();
    expect(stage).not.toHaveBeenCalled();
  });
});
