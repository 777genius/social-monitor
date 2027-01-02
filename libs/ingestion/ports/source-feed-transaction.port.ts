import type { FeedProjectionPort } from './feed-projection.port';
import type { SourceItemRepositoryPort } from './source-item-repository.port';

/** Atomic source and feed persistence. Callers must not perform network I/O inside the callback. */
export interface SourceFeedTransactionPort {
  run<T>(operation: (ports: { readonly sourceItems: SourceItemRepositoryPort;
    readonly feedProjection: FeedProjectionPort }) => Promise<T>): Promise<T>;
}
