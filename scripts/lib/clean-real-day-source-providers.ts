import { GitHubTrendingPageSourceProvider } from "@social-monitor/ingestion/adapters/source/github-trending-page/github-trending-page-source.provider";
import { HttpGitHubTrendingPageClient } from "@social-monitor/ingestion/adapters/source/github-trending-page/http-github-trending-page-client";
import { HackerNewsSourceProvider } from "@social-monitor/ingestion/adapters/source/hacker-news/hacker-news-source.provider";
import { HttpHackerNewsClient } from "@social-monitor/ingestion/adapters/source/hacker-news/http-hacker-news-client";
import { HttpRedditClient } from "@social-monitor/ingestion/adapters/source/reddit/http-reddit-client";
import { RedditAppOnlyTokenProvider } from "@social-monitor/ingestion/adapters/source/reddit/app-only-reddit-token-provider";
import { RedditRefreshTokenProvider } from "@social-monitor/ingestion/adapters/source/reddit/refresh-token-reddit-token-provider";
import { RedditSourceProvider } from "@social-monitor/ingestion/adapters/source/reddit/reddit-source.provider";
import { HttpRssClient } from "@social-monitor/ingestion/adapters/source/rss/http-rss-client";
import { RssSourceProvider } from "@social-monitor/ingestion/adapters/source/rss/rss-source.provider";
import { GrpcXDailyCollectorClient } from "@social-monitor/ingestion/adapters/source/x-twitter-experimental-daily/grpc-x-daily-collector-client";
import { DEFAULT_X_COLLECTOR_GRPC_TIMEOUT_MS } from "@social-monitor/ingestion/adapters/source/x-twitter-experimental-daily/x-collector-runtime-config";
import { XTwitterSourceProvider } from "@social-monitor/ingestion/adapters/source/x-twitter-experimental-daily/x-twitter-experimental-daily-source.provider";
import type { SourceProviderPort } from "@social-monitor/ingestion/ports";
import type { SystemClock } from "@social-monitor/shared-kernel";
import { sourceReadinessProfiles } from "@social-monitor/ingestion/adapters/source/source-readiness-profiles";
import { LazyCollectionProviderRegistry } from "./lazy-collection-provider-registry";

export const buildProviderRegistry = (
  clock: SystemClock,
  includeGitHub: boolean,
): LazyCollectionProviderRegistry => {
  // Keep one consistent configuration for this collection run, even though
  // individual providers are constructed only when first requested.
  const env = { ...process.env };
  const factories = new Map<string, () => SourceProviderPort>();
  if (includeGitHub) {
    factories.set("github-trending-page", () => new GitHubTrendingPageSourceProvider(
        new HttpGitHubTrendingPageClient(
          positiveIntegerEnv(env.GITHUB_TRENDING_TIMEOUT_MS, 10_000),
        ),
        clock,
      ),
    );
  }
  factories.set("hacker-news", () => new HackerNewsSourceProvider(
      new HttpHackerNewsClient(
        positiveIntegerEnv(env.HACKER_NEWS_TIMEOUT_MS, 10_000),
      ),
      clock,
    ));
  factories.set("reddit", () => new RedditSourceProvider(
      new HttpRedditClient(),
      RedditAppOnlyTokenProvider.fromEnvironment(env) ?? undefined,
      RedditRefreshTokenProvider.fromEnvironment(env),
    ));
  factories.set("rss", () => new RssSourceProvider(
      new HttpRssClient(positiveIntegerEnv(env.RSS_TIMEOUT_MS, 10_000)),
    ));
  const xCollectorAddress = env.X_COLLECTOR_GRPC_ADDRESS?.trim();
  if (xCollectorConfigured(env) && xCollectorAddress !== undefined) {
    factories.set("x-twitter", () => new XTwitterSourceProvider(
        GrpcXDailyCollectorClient.connect({
          address: xCollectorAddress,
          clock,
          options: {
            timeoutMs: positiveIntegerEnv(
              env.X_COLLECTOR_GRPC_TIMEOUT_MS,
              DEFAULT_X_COLLECTOR_GRPC_TIMEOUT_MS,
            ),
            serviceToken: optionalEnv(env.X_COLLECTOR_SERVICE_TOKEN),
          },
        }),
        clock,
      ),
    );
  }
  return new LazyCollectionProviderRegistry(factories, sourceReadinessProfiles);
};

export const xCollectorConfigured = (env: NodeJS.ProcessEnv = process.env): boolean =>
  (env.X_COLLECTOR_ENABLED === "1" ||
    env.X_COLLECTOR_EXPERIMENTAL_ENABLED === "1") &&
  optionalEnv(env.X_COLLECTOR_GRPC_ADDRESS) !== undefined;

const optionalEnv = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
};

const positiveIntegerEnv = (
  value: string | undefined,
  fallback: number,
): number => {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};
