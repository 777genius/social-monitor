import type { StagedFetchEvidence } from './source-observation-inbox.port';

/** Cursor values are ephemeral and must never be logged or persisted unprotected. */
export type StagedCursorWindow = { readonly baseCursor?: string; readonly nextCursor?: string };
export type StagedCursorBinding = { readonly tenantId: string; readonly workspaceId: string;
  readonly sourceBindingId: string; readonly scanJobId: string; readonly providerKey: string;
  readonly observedAt: Date; readonly payloadDigest: string; readonly projectionContextDigest: string | null;
  readonly fetchEvidence: StagedFetchEvidence };
export type StagedCursorEnvelope = { readonly schemaVersion: 1; readonly algorithm: 'aes-256-gcm';
  readonly keyId: string; readonly nonce: string; readonly ciphertext: string; readonly tag: string };
export interface StagedCursorProtectorPort {
  seal(binding: StagedCursorBinding, cursor: StagedCursorWindow): StagedCursorEnvelope;
  open(binding: StagedCursorBinding, envelope: unknown): StagedCursorWindow;
}
