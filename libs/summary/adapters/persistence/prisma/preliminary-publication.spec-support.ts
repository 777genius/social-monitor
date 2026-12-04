import { sealPreliminarySummaryEdition } from "../../../domain/value-objects/preliminary-summary-edition";
import type { PreliminarySummarySourceObservation } from "../../../domain/services/preliminary-summary-source-check";
import type { PreliminaryPublicationSqlClient } from "./preliminary-publication-sql";
import type { PreliminarySourceTransaction } from "./prisma-preliminary-summary-preview-sources";

export const preliminaryTestId = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
export function preliminaryFixture() {
  const scope = { tenantId: preliminaryTestId(1), workspaceId: preliminaryTestId(2), interestId: preliminaryTestId(3) };
  const actorId = preliminaryTestId(4);
  const sealed = sealPreliminarySummaryEdition({ schemaVersion: "preliminary-summary-edition-v1", ...scope,
    localDay: "2026-11-26", timezone: "Europe/Kyiv", periodStartedAt: "2026-11-25T22:00:00.000Z",
    periodEndedAt: "2026-11-26T22:00:00.000Z", reviewerId: actorId, reviewedAt: "2026-12-03T12:00:00.000Z",
    provenance: "editorially_prepared_preliminary", assessment: "not_jev_assessed",
    coverage: { status: "incomplete", disclosure: "Reviewed subset; collection remains incomplete." },
    title: "Synthetic edition", claims: [{ text: "Synthetic claim.", supportingLinks: [], citations: [{
      feedItemId: preliminaryTestId(5), sourceItemId: preliminaryTestId(6), sourceBindingId: preliminaryTestId(7),
      sourceRevisionSha256: "a".repeat(64), url: "https://example.com/article",
    }] }] });
  const key = { actorId, scope, localDay: sealed.edition.localDay, timezone: sealed.edition.timezone, idempotencyKey: "test-key" };
  const receipt = { publicationId: preliminaryTestId(8), editionDigest: sealed.digest,
    provenance: "editorially_prepared_preliminary" as const };
  const observations: PreliminarySummarySourceObservation[] = [{ ...scope, feedItemId: preliminaryTestId(5),
    sourceItemId: preliminaryTestId(6), sourceBindingId: preliminaryTestId(7), sourceTenantId: scope.tenantId,
    sourceWorkspaceId: scope.workspaceId, sourceItemBindingId: preliminaryTestId(7), sourceRevisionSha256: "a".repeat(64),
    canonicalUrl: "https://example.com/article", visibility: "visible", feedPublishedAt: "2026-11-01T00:00:00.123456Z" }];
  const query = jest.fn().mockResolvedValue([{ result: { status: "published", receipt } }]);
  const execute = jest.fn().mockResolvedValue(0);
  const state = { loseAcknowledgement: false };
  const transaction = jest.fn(async (operation: (tx: PreliminarySourceTransaction) => Promise<unknown>, options: unknown) => {
    void options;
    const result = await operation({ $queryRawUnsafe: query, $executeRawUnsafe: execute });
    if (state.loseAcknowledgement) throw new Error("Lost commit acknowledgement");
    return result;
  });
  const client = { $transaction: transaction } as unknown as PreliminaryPublicationSqlClient;
  return { scope, actorId, sealed, key, receipt, observations, query, execute, transaction, state, client };
}
