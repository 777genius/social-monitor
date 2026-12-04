import type { PreliminaryPublicationStore } from "../../application/contracts/preliminary-summary-publication";
import { sealPreliminarySummaryEdition } from "../../domain/value-objects/preliminary-summary-edition";
import { ReconcilePreliminaryPublicationUseCase } from "./reconcile-preliminary-publication.use-case";

const request = () => {
  const edition = {
    schemaVersion: "preliminary-summary-edition-v1" as const,
    tenantId: "tenant", workspaceId: "workspace", interestId: "interest", reviewerId: "editor",
    localDay: "2026-11-26", timezone: "Europe/Kyiv", reviewedAt: "2026-12-03T12:00:00.000Z",
    periodStartedAt: "2026-11-25T22:00:00.000Z", periodEndedAt: "2026-11-26T22:00:00.000Z",
    provenance: "editorially_prepared_preliminary" as const, assessment: "not_jev_assessed" as const,
    coverage: { status: "incomplete" as const, disclosure: "Partial coverage." }, title: "Synthetic preview",
    claims: [{ text: "A synthetic claim.", supportingLinks: [], citations: [{ feedItemId: "feed",
      sourceItemId: "source", sourceBindingId: "binding", sourceRevisionSha256: "a".repeat(64),
      url: "https://example.com/article" }] }],
  };
  return { actorId: "editor", idempotencyKey: "key-26", edition,
    previewDigest: sealPreliminarySummaryEdition(edition).digest };
};

describe("preliminary publication reconciliation", () => {
  it("returns an authorized committed receipt only when its digest matches the request", async () => {
    const input = request();
    const receipt = { publicationId: "00000000-0000-7000-8000-000000000001",
      editionDigest: input.previewDigest, provenance: "editorially_prepared_preliminary" as const };
    const store: PreliminaryPublicationStore = { publish: jest.fn(), reconcile: jest.fn()
      .mockResolvedValueOnce({ status: "committed", receipt })
      .mockResolvedValueOnce({ status: "committed", receipt: { ...receipt, editionDigest: "b".repeat(64) } }) };
    const useCase = new ReconcilePreliminaryPublicationUseCase({ check: async () => "allowed" }, store);
    const committed = await useCase.execute(input);
    expect(committed.ok && committed.value).toEqual({ status: "committed", receipt });
    const mismatched = await useCase.execute(input);
    expect(mismatched.ok && mismatched.value.status).toBe("unknown");
    expect(store.publish).not.toHaveBeenCalled();
  });

  it("reports proven absence separately from an uncertain or failed reconciliation", async () => {
    const store: PreliminaryPublicationStore = { publish: jest.fn(), reconcile: jest.fn()
      .mockResolvedValueOnce({ status: "absent" }).mockResolvedValueOnce({ status: "unknown" })
      .mockRejectedValueOnce(new Error("synthetic lost connection")) };
    const useCase = new ReconcilePreliminaryPublicationUseCase({ check: async () => "allowed" }, store);
    for (const status of ["absent", "unknown", "unknown"]) {
      const result = await useCase.execute(request());
      expect(result.ok && result.value.status).toBe(status);
    }
    expect(store.publish).not.toHaveBeenCalled();
  });

  it("does not read a receipt after access denial or access failure", async () => {
    const store: PreliminaryPublicationStore = { publish: jest.fn(), reconcile: jest.fn() };
    for (const [check, expected] of [
      [async () => "denied" as const, "authorization.denied"],
      [async () => { throw new Error("private detail"); }, "external.dependency_unavailable"],
    ] as const) {
      const result = await new ReconcilePreliminaryPublicationUseCase({ check }, store).execute(request());
      expect(!result.ok && result.error.code).toBe(expected);
    }
    expect(store.reconcile).not.toHaveBeenCalled();
  });
});
