import type { FetchedSourceItem, SourceObservationInboxPort, StageSourceObservationsCommand } from '../../ports';
import { sanitizeFetchedSourceItem } from './scan-source-sanitization';

/** The inbox is a durable pre-projection record, never evidence of feed coverage. */
export const stageSourceObservations = async (
  inbox: SourceObservationInboxPort,
  command: Omit<StageSourceObservationsCommand, 'observations'> & { readonly items: readonly FetchedSourceItem[] },
): Promise<void> => {
  const observations = command.items.map((item) => {
    const safe = sanitizeFetchedSourceItem(item);
    return {
      externalId: safe.externalId, canonicalUrl: safe.canonicalUrl, title: safe.title, body: safe.body,
      publishedAt: safe.publishedAt.toISOString(),
      ...(safe.authorHandle === undefined ? {} : { authorHandle: safe.authorHandle }),
      ...(safe.metadata === undefined ? {} : { metadata: safe.metadata }),
    };
  });
  await inbox.stage({ tenantId: command.tenantId, workspaceId: command.workspaceId,
    sourceBindingId: command.sourceBindingId, scanJobId: command.scanJobId, providerKey: command.providerKey,
    observedAt: command.observedAt,
    ...(command.projectionContextDigest === undefined ? {} : { projectionContextDigest: command.projectionContextDigest }),
    ...(command.fetchEvidence === undefined ? {} : { fetchEvidence: command.fetchEvidence }),
    ...(command.cursorWindow === undefined ? {} : { cursorWindow: command.cursorWindow }),
    observations });
};
