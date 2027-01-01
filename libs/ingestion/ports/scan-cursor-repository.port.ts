import type { TenantId, WorkspaceId } from '@social-monitor/shared-kernel';

export type SaveScanCursorCommand = {
  readonly tenantId: TenantId;
  readonly workspaceId: WorkspaceId;
  readonly sourceBindingId: string;
  readonly providerKey: string;
  readonly cursor: string;
  readonly committedAt: Date;
  /** Present on worker scans; durable writers must verify this admission at commit. */
  readonly scan?: { readonly scanJobId: string; readonly admissionId?: string };
};

export type FindScanCursorQuery = {
  readonly tenantId: TenantId;
  readonly workspaceId: WorkspaceId;
  readonly sourceBindingId: string;
  readonly providerKey: string;
  /** Durable readers must prove the admission for the scan that consumes this cursor. */
  readonly scan?: { readonly scanJobId: string; readonly admissionId?: string };
};

export type ScanCursorRecord = Omit<SaveScanCursorCommand, 'scan'>;

export interface ScanCursorRepositoryPort {
  save(command: SaveScanCursorCommand): Promise<void>;
  findBySourceBinding(query: FindScanCursorQuery): Promise<ScanCursorRecord | null>;
}
