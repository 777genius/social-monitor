import { SystemClock } from '@social-monitor/shared-kernel';
import { SourceFetchError } from '@social-monitor/ingestion/ports';
import { buildProviderRegistry } from './clean-real-day-source-providers';

it('isolates malformed Reddit initialization from other collection providers', async () => {
  const previous = process.env.REDDIT_REFRESH_TOKEN_URL;
  process.env.REDDIT_REFRESH_TOKEN_URL = 'http://example.invalid/synthetic-private-path';
  try {
    const registry = buildProviderRegistry(new SystemClock(), true);
    const failure = await registry.getProvider('reddit').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SourceFetchError);
    expect(failure).toMatchObject({ providerKey: 'reddit', kind: 'unknown', retryable: false,
      message: 'Provider initialization failed' });
    const healthy = await registry.getProvider('hacker-news');
    expect(healthy?.key()).toBe('hacker-news');
    expect(await registry.getProvider('hacker-news')).toBe(healthy);
    expect((await registry.getProvider('rss'))?.key()).toBe('rss');
    const profiles = await registry.listCapabilityProfiles();
    expect(profiles.map((profile) => profile.providerKey)).toEqual(expect.arrayContaining(['hacker-news', 'rss']));
    expect(profiles.map((profile) => profile.providerKey)).not.toContain('reddit');
    expect((await registry.listReadinessProfiles()).map((profile) => profile.providerKey)).toContain('reddit');
  } finally {
    if (previous === undefined) delete process.env.REDDIT_REFRESH_TOKEN_URL;
    else process.env.REDDIT_REFRESH_TOKEN_URL = previous;
  }
});
