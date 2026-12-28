import { tenantId, type Clock, type DomainError, workspaceId } from '@social-monitor/shared-kernel';

import type {
  FetchSourceItemsCommand,
  FetchSourceItemsResult,
  SourceFetcherPort,
} from '../../ports';
import { CircuitBreakerSourceFetcherAdapter } from './circuit-breaker-source-fetcher.adapter';

class MutableClock implements Clock {
  constructor(private current: Date) {}

  now(): Date {
    return new Date(this.current.getTime());
  }

  advance(milliseconds: number): void {
    this.current = new Date(this.current.getTime() + milliseconds);
  }
}

class FailingSourceFetcher implements SourceFetcherPort {
  readonly calls: FetchSourceItemsCommand[] = [];

  async fetch(command: FetchSourceItemsCommand): Promise<FetchSourceItemsResult> {
    this.calls.push(command);
    throw new Error('Provider unavailable');
  }
}

const command: FetchSourceItemsCommand = {
  tenantId: tenantId('tenant-1'),
  workspaceId: workspaceId('workspace-1'),
  sourceBindingId: 'source-binding-1',
  scanJobId: 'scan-job-1',
  providerKey: 'fake-source',
  sourceQuery: { mode: 'search', query: 'monitoring' },
  correlationId: 'correlation-1',
  cursor: 'cursor-before-scan',
};

describe('CircuitBreakerSourceFetcherAdapter', () => {
  it('opens after threshold failures and skips provider calls during cooldown', async () => {
    const clock = new MutableClock(new Date('2026-06-07T00:00:00.000Z'));
    const delegate = new FailingSourceFetcher();
    const fetcher = new CircuitBreakerSourceFetcherAdapter(delegate, clock, {
      failureThreshold: 2,
      cooldownSeconds: 60,
    });

    await expect(fetcher.fetch(command)).rejects.toThrow('Provider unavailable');
    await expect(fetcher.fetch(command)).rejects.toThrow('Provider unavailable');
    await expect(fetcher.fetch(command)).rejects.toMatchObject({
      code: 'external.dependency_unavailable',
      message: 'Source provider circuit is open',
    } satisfies Partial<DomainError>);

    expect(delegate.calls).toHaveLength(2);
  });

  it('allows a provider call after cooldown expires', async () => {
    const clock = new MutableClock(new Date('2026-06-07T00:00:00.000Z'));
    const delegate = new FailingSourceFetcher();
    const fetcher = new CircuitBreakerSourceFetcherAdapter(delegate, clock, {
      failureThreshold: 1,
      cooldownSeconds: 60,
    });

    await expect(fetcher.fetch(command)).rejects.toThrow('Provider unavailable');
    await expect(fetcher.fetch(command)).rejects.toThrow('Source provider circuit is open');
    clock.advance(60_001);
    await expect(fetcher.fetch(command)).rejects.toThrow('Provider unavailable');

    expect(delegate.calls).toHaveLength(2);
  });

  it('does not share a circuit between different scopes whose identifiers contain separators', async () => {
    const calls: FetchSourceItemsCommand[] = [];
    const first = { ...command, tenantId: tenantId('tenant:west'), workspaceId: workspaceId('workspace') };
    const second = { ...command, tenantId: tenantId('tenant'), workspaceId: workspaceId('west:workspace') };
    const fetcher = new CircuitBreakerSourceFetcherAdapter({
      async fetch(input) {
        calls.push(input);
        if (input.tenantId === first.tenantId) throw new Error('Synthetic first-source outage');
        return { items: [], warnings: [] };
      },
    }, new MutableClock(new Date('2026-06-07T00:00:00.000Z')), {
      failureThreshold: 1, cooldownSeconds: 60,
    });
    await expect(fetcher.fetch(first)).rejects.toThrow('Synthetic first-source outage');
    await expect(fetcher.fetch(second)).resolves.toMatchObject({ items: [] });
    expect(calls).toHaveLength(2);
  });

  it('does not retain the previous provider circuit when a binding changes provider', async () => {
    const calls: FetchSourceItemsCommand[] = [];
    const fetcher = new CircuitBreakerSourceFetcherAdapter({
      async fetch(input) {
        calls.push(input);
        if (input.providerKey === command.providerKey) throw new Error('Synthetic old-provider outage');
        return { items: [], warnings: [] };
      },
    }, new MutableClock(new Date('2026-06-07T00:00:00.000Z')), {
      failureThreshold: 1, cooldownSeconds: 60,
    });
    await expect(fetcher.fetch(command)).rejects.toThrow('Synthetic old-provider outage');
    await expect(fetcher.fetch({ ...command, providerKey: 'new-provider' })).resolves.toMatchObject({ items: [] });
    expect(calls).toHaveLength(2);
  });

  it('keeps binding and provider components unambiguous', async () => {
    const first = { ...command, sourceBindingId: 'binding:segment', providerKey: 'source' };
    const second = { ...command, sourceBindingId: 'binding', providerKey: 'segment:source' };
    const fetcher = new CircuitBreakerSourceFetcherAdapter({
      async fetch(input) {
        if (input.sourceBindingId === first.sourceBindingId) throw new Error('Synthetic source outage');
        return { items: [], warnings: [] };
      },
    }, new MutableClock(new Date('2026-06-07T00:00:00.000Z')), {
      failureThreshold: 1, cooldownSeconds: 60,
    });
    await expect(fetcher.fetch(first)).rejects.toThrow('Synthetic source outage');
    await expect(fetcher.fetch(second)).resolves.toMatchObject({ items: [] });
  });
});
