import { Test } from '@nestjs/testing';
import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import {
  MONITORING_CONFIG_PROTECTOR,
  MONITORING_SOURCE_BINDING_REPOSITORY,
  MONITORING_SOURCE_CREDENTIAL_RESOLVER,
} from '@social-monitor/monitoring/interfaces/rest/monitoring-provider-tokens';

import { CircuitBreakerSourceFetcherAdapter } from '../../adapters/source/circuit-breaker-source-fetcher.adapter';
import { GitHubRepoRadarSourceProvider } from '../../adapters/source/github-repo-radar/github-repo-radar-source.provider';
import { InMemorySourceProviderRegistry } from '../../adapters/source/in-memory-source-provider.registry';
import { MonitoringSourceConfigReaderAdapter } from '../../adapters/source/monitoring-source-config-reader.adapter';
import { RegistrySourceFetcherAdapter } from '../../adapters/source/registry-source-fetcher.adapter';
import { RedditAppOnlyTokenProvider } from '../../adapters/source/reddit/app-only-reddit-token-provider';
import { RedditRefreshTokenProvider } from '../../adapters/source/reddit/refresh-token-reddit-token-provider';
import { RedditSourceProvider } from '../../adapters/source/reddit/reddit-source.provider';
import type { RedditTokenProviderPort } from '../../adapters/source/reddit/reddit-token-provider.port';
import type { RedditRefreshTokenProviderPort } from '../../adapters/source/reddit/refresh-token-reddit-token-provider';
import {
  INGESTION_SOURCE_PROVIDER_RUNTIME_SETTINGS,
  parseXPromotionAuthorityRegistry,
  resolveSourceProviderRuntimeSettings,
} from './source-provider-registry-provider-tokens';
import { sourceProviderRegistryProviders } from './source-provider-registry.providers';

describe('sourceProviderRegistryProviders', () => {
  it('defers invalid Reddit token configuration until that token provider is used', async () => {
    const moduleRef = await Test.createTestingModule({ providers: [
      ...sourceProviderRegistryProviders,
      { provide: INGESTION_SOURCE_PROVIDER_RUNTIME_SETTINGS, useValue: resolveSourceProviderRuntimeSettings({
        SOCIAL_MONITOR_RUNTIME_PROFILE: 'deterministic-test', REDDIT_APP_CLIENT_ID: 'synthetic-id',
        REDDIT_APP_CLIENT_SECRET: 'synthetic-secret', REDDIT_APP_TOKEN_URL: 'http://example.invalid/token',
        REDDIT_REFRESH_TOKEN_URL: 'http://example.invalid/refresh' }) },
      { provide: MONITORING_SOURCE_BINDING_REPOSITORY, useValue: { findById: async () => null } },
      { provide: MONITORING_CONFIG_PROTECTOR, useValue: { unprotect: async (config: unknown) => config } },
      { provide: MONITORING_SOURCE_CREDENTIAL_RESOLVER, useValue: { resolve: async () => null } },
    ] }).compile();
    try {
      expect(await moduleRef.get(InMemorySourceProviderRegistry).getProvider('hacker-news')).not.toBeNull();
      const app = moduleRef.get<RedditTokenProviderPort>(RedditAppOnlyTokenProvider);
      const refresh = moduleRef.get<RedditRefreshTokenProviderPort>(RedditRefreshTokenProvider);
      const appError: unknown = await app.getAccessToken().catch((error: unknown) => error);
      const refreshError: unknown = await refresh.getAccessToken({ clientId: 'synthetic-id', refreshToken: 'synthetic-token' })
        .catch((error: unknown) => error);
      const reddit = moduleRef.get(RedditSourceProvider);
      for (const error of [appError, refreshError]) {
        expect(reddit.classifyError(error)).toEqual({ kind: 'unknown', retryable: false,
          message: 'Provider initialization failed' });
      }
      const fetcher = new RegistrySourceFetcherAdapter(new InMemorySourceProviderRegistry([reddit], []));
      await expect(fetcher.fetch({ tenantId: tenantId('synthetic-tenant'), workspaceId: workspaceId('synthetic-workspace'),
        sourceBindingId: 'synthetic-reddit', scanJobId: 'synthetic-job', correlationId: 'synthetic',
        providerKey: 'reddit', sourceQuery: { mode: 'search', query: 'synthetic' } }))
        .rejects.toMatchObject({ providerKey: 'reddit', kind: 'unknown', retryable: false,
          message: 'Provider initialization failed' });
      expect(await moduleRef.get(InMemorySourceProviderRegistry).getProvider('hacker-news')).not.toBeNull();
    } finally { await moduleRef.close(); }
  });

  it('fails closed for absent or malformed platform X authority registries', () => {
    expect(parseXPromotionAuthorityRegistry(undefined)).toEqual([]);
    expect(parseXPromotionAuthorityRegistry('{"cursor_ai":true}')).toEqual([]);
    expect(parseXPromotionAuthorityRegistry('["not-a-handle!"]')).toEqual([]);
    expect(parseXPromotionAuthorityRegistry(
      '{"version":"x_promotion_authority_registry.v0","verifiedHandles":["cursor_ai"]}',
    )).toEqual([]);
    expect(parseXPromotionAuthorityRegistry(
      '{"version":"x_promotion_authority_registry.v1","verifiedHandles":["cursor_ai"],"tenant":"workspace"}',
    )).toEqual([]);
  });

  it('accepts only exact verified handles from the versioned composition input', () => {
    expect(parseXPromotionAuthorityRegistry(
      '{"version":"x_promotion_authority_registry.v1","verifiedHandles":["@Cursor_AI","anthropic"]}',
    ))
      .toEqual(['cursor_ai', 'anthropic']);
  });
  it('wires reusable source provider runtime outside the ingestion worker app', async () => {
    const moduleRef = await Test.createTestingModule({
      providers: [
        ...sourceProviderRegistryProviders,
        {
          provide: INGESTION_SOURCE_PROVIDER_RUNTIME_SETTINGS,
          useValue: resolveSourceProviderRuntimeSettings({
            SOCIAL_MONITOR_RUNTIME_PROFILE: 'deterministic-test',
          }),
        },
        {
          provide: MONITORING_SOURCE_BINDING_REPOSITORY,
          useValue: {
            findById: async () => null,
          },
        },
        {
          provide: MONITORING_CONFIG_PROTECTOR,
          useValue: {
            unprotect: async (config: unknown) => config,
          },
        },
        {
          provide: MONITORING_SOURCE_CREDENTIAL_RESOLVER,
          useValue: {
            resolve: async () => {
              throw new Error('should not resolve credentials during wiring');
            },
          },
        },
      ],
    }).compile();

    try {
      expect(moduleRef.get(InMemorySourceProviderRegistry)).toBeInstanceOf(
        InMemorySourceProviderRegistry,
      );
      expect(moduleRef.get(CircuitBreakerSourceFetcherAdapter)).toBeInstanceOf(
        CircuitBreakerSourceFetcherAdapter,
      );
      expect(moduleRef.get(MonitoringSourceConfigReaderAdapter)).toBeInstanceOf(
        MonitoringSourceConfigReaderAdapter,
      );
      expect(moduleRef.get(GitHubRepoRadarSourceProvider)).toBeInstanceOf(
        GitHubRepoRadarSourceProvider,
      );
    } finally {
      await moduleRef.close();
    }
  });
});
