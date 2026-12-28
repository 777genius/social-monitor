import type { JsonObject, TenantId, WorkspaceId } from '@social-monitor/shared-kernel';
import type { SourcePaginationStopReason } from './source-fetcher.port';
import type { StagedCursorWindow } from './staged-cursor-protector.port';

/** A sanitized observation only; storing it does not mean feed projection or scan completion. */
export type SourceObservationInboxEntry = {
  readonly externalId: string;
  readonly canonicalUrl: string;
  readonly title: string;
  readonly body: string;
  readonly authorHandle?: string;
  readonly publishedAt: string;
  readonly metadata?: JsonObject;
};

export type StagedFetchEvidence = {
  readonly schemaVersion: 1;
  readonly returnedItemCount: number;
  readonly conversationUnitCount: number;
  readonly hasBaseCursor: boolean;
  readonly hasNextCursor: boolean;
  readonly warningCount: number;
} & ({ readonly telemetryState: 'absent' | 'invalid' } | { readonly telemetryState: 'reported'; readonly telemetry: {
  readonly targetItemCount: number; readonly collectedItemCount: number; readonly acceptedItemCount: number;
  readonly outsideWindowItemCount: number; readonly pageCount: number; readonly paginationDuplicateItemCount: number;
  readonly paginationStopReason: SourcePaginationStopReason; readonly rateLimitEventCount: number;
  readonly collectionComplete: boolean | null; readonly contentComplete: boolean | null; readonly backfillPending: boolean | null;
} });

export type StageSourceObservationsCommand = {
  readonly tenantId: TenantId;
  readonly workspaceId: WorkspaceId;
  readonly sourceBindingId: string;
  readonly scanJobId: string;
  readonly providerKey: string;
  /** Fixed for the attempt; replaying the same item with another time is rejected. */
  readonly observedAt: Date;
  /** Absent when the original context cannot safely be bound for replay. */
  readonly projectionContextDigest?: string;
  readonly fetchEvidence?: StagedFetchEvidence;
  /** Ephemeral input; a durable adapter must encrypt it or reject the write. */
  readonly cursorWindow?: StagedCursorWindow;
  readonly observations: readonly SourceObservationInboxEntry[];
};

export interface SourceObservationInboxPort {
  stage(command: StageSourceObservationsCommand): Promise<void>;
}
