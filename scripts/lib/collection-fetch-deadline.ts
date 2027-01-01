import { SourceFetchError, type FetchSourceItemsCommand, type FetchSourceItemsResult,
  type SourceFetcherPort } from '@social-monitor/ingestion/ports';

/** Abort provider I/O at the deadline; never declare completion until it settles. */
export class CollectionFetchDeadline implements SourceFetcherPort {
  constructor(private readonly delegate: SourceFetcherPort, private readonly timeoutMs: number) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000) {
      throw new Error('Invalid source fetch deadline');
    }
  }

  async fetch(command: FetchSourceItemsCommand): Promise<FetchSourceItemsResult> {
    const controller = new AbortController();
    const signal = command.signal === undefined ? controller.signal : AbortSignal.any([command.signal, controller.signal]);
    let expired = false;
    const timer = setTimeout(() => { expired = true; controller.abort(); }, this.timeoutMs);
    try {
      const result = await this.delegate.fetch({ ...command, signal });
      if (expired) throw this.deadlineError(command);
      signal.throwIfAborted();
      return result;
    } catch (error) {
      if (expired) throw this.deadlineError(command);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private deadlineError(command: FetchSourceItemsCommand): SourceFetchError {
    return new SourceFetchError({ providerKey: command.providerKey,
      kind: 'unavailable', retryable: false, message: 'Source fetch deadline exceeded' });
  }
}
