import { sourceProjectionContextDigest, type SourceProjectionContext } from './source-projection-context-digest';

const context: SourceProjectionContext = { tenantId: 'tenant', workspaceId: 'workspace', sourceBindingId: 'binding',
  providerKey: 'fixture', interestId: 'interest', interestQuery: 'synthetic interest', sourceQueryMode: 'search',
  sourceQuery: 'synthetic source' };

describe('source projection context digest', () => {
  it('binds every scope and query component', () => {
    const initial = sourceProjectionContextDigest(context);
    expect(initial).toMatch(/^[0-9a-f]{64}$/);
    expect(sourceProjectionContextDigest({ ...context })).toBe(initial);
    for (const changed of [
      { ...context, tenantId: 'other' }, { ...context, workspaceId: 'other' }, { ...context, sourceBindingId: 'other' },
      { ...context, providerKey: 'other' }, { ...context, interestId: 'other' }, { ...context, interestQuery: 'other' },
      { ...context, sourceQueryMode: 'listing' as const }, { ...context, sourceQuery: 'other' },
    ]) expect(sourceProjectionContextDigest(changed)).not.toBe(initial);
  });
  it('does not bind empty queries or detected credentials', () => {
    expect(sourceProjectionContextDigest({ ...context, sourceQuery: ' ' })).toBeUndefined();
    expect(sourceProjectionContextDigest({ ...context, sourceQuery: 'token=fixture-secret-value' })).toBeUndefined();
    expect(sourceProjectionContextDigest({ ...context, interestQuery: 'https://user:fixture-secret-value@example.test/' })).toBeUndefined();
  });
});
