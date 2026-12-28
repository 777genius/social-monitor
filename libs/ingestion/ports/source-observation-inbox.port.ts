import type { JsonObject, TenantId, WorkspaceId } from '@social-monitor/shared-kernel';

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
  readonly observations: readonly SourceObservationInboxEntry[];
};

export interface SourceObservationInboxPort {
  stage(command: StageSourceObservationsCommand): Promise<void>;
}
