import { sourceProjectionContextDigest, type SourceBinding } from '../../domain';
import type { ScanCursorRepositoryPort, ScanLease, SourceFetcherPort, SourceObservationInboxPort } from '../../ports';
import type { ExecuteScanCommand } from './execute-scan.command';
import { stageSourceObservations } from './stage-source-observations';
import { summarizeStagedFetch } from './staged-fetch-evidence';

/**
 * Fetch-only worker boundary. A staged batch is not a completed scan: an
 * independent projector must commit the feed and cursor before success.
 * Database admission and process supervision remain the caller's duty.
 */
export async function captureSourceObservations(
  command: ExecuteScanCommand,
  binding: SourceBinding,
  lease: ScanLease,
  observedAt: Date,
  dependencies: {
    readonly fetcher: SourceFetcherPort;
    readonly cursors: Pick<ScanCursorRepositoryPort, 'findBySourceBinding'>;
    readonly inbox: SourceObservationInboxPort;
    readonly now: () => Date;
  },
): Promise<{ readonly state: 'staged'; readonly fetched: number }> {
  if (lease.sourceAdmissionId === undefined || lease.sourceBindingId !== binding.sourceBindingId ||
      lease.scanJobId !== command.scanJobId || lease.tenantId !== command.tenantId || lease.workspaceId !== command.workspaceId ||
      binding.tenantId !== command.tenantId || binding.workspaceId !== command.workspaceId ||
      binding.sourceBindingId !== command.sourceBindingId || binding.interestId !== command.interestId ||
      binding.providerKey !== command.providerKey || !Number.isFinite(observedAt.getTime())) {
    throw new Error('Invalid staged capture scope or admission');
  }
  const assertLeaseTime = () => {
    const now = dependencies.now().getTime();
    if (!Number.isFinite(now) || !Number.isFinite(lease.expiresAt.getTime()) || now >= lease.expiresAt.getTime()) {
      throw new Error('Staged capture lease expired');
    }
  };
  assertLeaseTime();
  const cursor = await dependencies.cursors.findBySourceBinding({ tenantId: command.tenantId,
    workspaceId: command.workspaceId, sourceBindingId: binding.sourceBindingId, providerKey: binding.providerKey,
    scan: { scanJobId: lease.scanJobId, admissionId: lease.sourceAdmissionId } });
  if (cursor !== null && (cursor.tenantId !== command.tenantId || cursor.workspaceId !== command.workspaceId ||
      cursor.sourceBindingId !== binding.sourceBindingId || cursor.providerKey !== binding.providerKey)) {
    throw new Error('Staged capture cursor scope mismatch');
  }
  const fetched = await dependencies.fetcher.fetch({ tenantId: command.tenantId, workspaceId: command.workspaceId,
    sourceBindingId: binding.sourceBindingId, scanJobId: command.scanJobId, providerKey: binding.providerKey,
    sourceQuery: command.sourceQuery, correlationId: command.correlationId,
    ...(cursor?.cursor === undefined ? {} : { cursor: cursor.cursor }) });
  assertLeaseTime();
  // Conversation units cannot be represented in this inbox. Advancing a
  // cursor after dropping them would silently lose data.
  if ((fetched.conversationUnits?.length ?? 0) !== 0) throw new Error('Staged capture cannot persist conversation units');
  await stageSourceObservations(dependencies.inbox, { tenantId: command.tenantId, workspaceId: command.workspaceId,
    sourceBindingId: binding.sourceBindingId, scanJobId: command.scanJobId, providerKey: binding.providerKey,
    observedAt, items: fetched.items,
    projectionContextDigest: sourceProjectionContextDigest({ tenantId: command.tenantId, workspaceId: command.workspaceId,
      sourceBindingId: binding.sourceBindingId, providerKey: binding.providerKey, interestId: binding.interestId,
      interestQuery: command.interestQuerySnapshot ?? command.sourceQuery.query,
      sourceQueryMode: command.sourceQuery.mode, sourceQuery: command.sourceQuery.query }),
    fetchEvidence: summarizeStagedFetch(fetched, cursor?.cursor !== undefined),
    cursorWindow: { ...(cursor?.cursor === undefined ? {} : { baseCursor: cursor.cursor }),
      ...(fetched.nextCursor === undefined ? {} : { nextCursor: fetched.nextCursor }) },
  });
  return { state: 'staged', fetched: fetched.items.length };
}
