import type { ArticleCaptureRepository } from './article-capture-repository';
import type { TenantId, WorkspaceId } from '@social-monitor/shared-kernel';

import type { SourceItem } from '../domain';

export type SaveSourceItemsCommand = {
  readonly tenantId: TenantId;
  readonly workspaceId: WorkspaceId;
  readonly providerKey: string;
  readonly items: readonly SourceItem[];
  /** Worker-scoped admission; durable writers verify it in the write transaction. */
  readonly scan?: { readonly sourceBindingId: string; readonly scanJobId: string; readonly admissionId?: string };
  /** Reliable candidate memory proved unchanged provider-native input in this binding. */
  readonly unchangedNativeExternalIds?: readonly string[];
};

export type SavedSourceItemRef = {
  readonly externalId: string;
  readonly sourceItemId: string;
  readonly persistedItem: SourceItem;
  /** Read-only binding-scoped view for a stale cross-binding retry; never persisted. */
  readonly projectionItem?: SourceItem;
  readonly inserted: boolean;
  readonly mutationKind: "inserted" | "content_updated" | "unchanged";
  /** A missing-only historical projection must not refresh retained metrics. */
  readonly skipEngagementRefresh?: true;
};

export type SaveSourceItemsResult = {
  readonly inserted: number;
  readonly contentUpdated: number;
  readonly skippedDuplicates: number;
  readonly items: readonly SavedSourceItemRef[];
};

// Raised when a repository implementation violates the saveBatch contract,
// e.g. returns a mismatched or conflicting set of saved item refs.
export class SourceItemPersistenceContractError extends Error {
  override readonly name = 'SourceItemPersistenceContractError';
}

export interface SourceItemRepositoryPort extends Partial<ArticleCaptureRepository> {
  saveBatch(command: SaveSourceItemsCommand): Promise<SaveSourceItemsResult>;
}
