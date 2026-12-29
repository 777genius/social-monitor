import { SourceFetchError, type SourceProviderPort, type SourceProviderRegistryPort,
  type SourceReadinessProfile } from '@social-monitor/ingestion/ports';
import { InMemorySourceProviderRegistry } from '@social-monitor/ingestion/adapters/source/in-memory-source-provider.registry';

/** Collection-specific lazy construction keeps provider setup failures local to the scan. */
export class LazyCollectionProviderRegistry implements SourceProviderRegistryPort {
  private readonly providers = new Map<string, SourceProviderPort>();
  private readonly readiness: InMemorySourceProviderRegistry;

  constructor(private readonly factories: ReadonlyMap<string, () => SourceProviderPort>,
    readiness: readonly SourceReadinessProfile[]) {
    this.readiness = new InMemorySourceProviderRegistry([], readiness);
  }

  async getProvider(key: string): Promise<SourceProviderPort | null> {
    const cached = this.providers.get(key);
    if (cached !== undefined) return cached;
    const factory = this.factories.get(key);
    if (factory === undefined) return null;
    try {
      const provider = factory();
      if (provider.key() !== key) throw new Error('Provider factory identity mismatch');
      this.providers.set(key, provider);
      return provider;
    } catch {
      // Constructors may include credentials or endpoints in their errors.
      // Do not attribute an unclassified setup failure to a provider outage.
      throw new SourceFetchError({ providerKey: key, kind: 'unknown', retryable: false,
        message: 'Provider initialization failed' });
    }
  }

  async listCapabilityProfiles(): Promise<readonly ReturnType<SourceProviderPort['capabilityProfile']>[]> {
    const profiles: ReturnType<SourceProviderPort['capabilityProfile']>[] = [];
    for (const key of this.factories.keys()) {
      let provider: SourceProviderPort | null;
      try {
        provider = await this.getProvider(key);
      } catch (error) {
        // A failed constructor has no capability profile. Readiness remains
        // available so callers can show that source as unavailable.
        if (error instanceof SourceFetchError) continue;
        throw error;
      }
      if (provider !== null) profiles.push(provider.capabilityProfile());
    }
    return profiles;
  }

  getReadinessProfile(key: string) { return this.readiness.getReadinessProfile(key); }
  listReadinessProfiles() { return this.readiness.listReadinessProfiles(); }
}
