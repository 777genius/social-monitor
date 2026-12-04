import type { PreliminaryPublicationStore } from "../../application/contracts/preliminary-summary-publication";
import { sealPreliminarySummaryEdition } from "../../domain/value-objects/preliminary-summary-edition";
import { PublishPreliminarySummaryUseCase } from "./publish-preliminary-summary.use-case";
import { ReconcilePreliminaryPublicationUseCase } from "./reconcile-preliminary-publication.use-case";

const edition = () => ({
  schemaVersion: "preliminary-summary-edition-v1" as const,
  tenantId: "tenant", workspaceId: "workspace", interestId: "interest",
  localDay: "2026-11-26", timezone: "Europe/Kyiv", reviewerId: "editor",
  periodStartedAt: "2026-11-25T22:00:00.000Z", periodEndedAt: "2026-11-26T22:00:00.000Z",
  reviewedAt: "2026-12-03T12:00:00.000Z", provenance: "editorially_prepared_preliminary" as const,
  assessment: "not_jev_assessed" as const, coverage: { status: "incomplete" as const, disclosure: "Partial." },
  title: "Synthetic review", claims: [{ text: "A synthetic claim.", supportingLinks: [], citations: [{
    feedItemId: "feed", sourceItemId: "source", sourceBindingId: "binding",
    sourceRevisionSha256: "a".repeat(64), url: "https://example.com/article",
  }] }],
});
const command = () => {
  const value = edition();
  return { actorId: "editor", idempotencyKey: "day-26", previewDigest: sealPreliminarySummaryEdition(value).digest,
    edition: value };
};
const receipt = (digest: string) => ({ publicationId: "00000000-0000-7000-8000-000000000001",
  editionDigest: digest, provenance: "editorially_prepared_preliminary" as const });
const access = { check: jest.fn(async () => "allowed" as const) };

describe("preliminary publication boundary", () => {
  beforeEach(() => { access.check.mockClear(); });

  it("passes an immutable scoped request to the atomic store and verifies its receipt", async () => {
    const input = command();
    const store: PreliminaryPublicationStore = { publish: jest.fn().mockResolvedValue({
      status: "published", receipt: receipt(input.previewDigest),
    }), reconcile: jest.fn() };
    const result = await new PublishPreliminarySummaryUseCase(access, store).execute(input);
    expect(result.ok && result.value.status).toBe("published");
    expect(store.publish).toHaveBeenCalledWith(expect.objectContaining({ key: {
      actorId: "editor", scope: { tenantId: "tenant", workspaceId: "workspace", interestId: "interest" },
      localDay: "2026-11-26", timezone: "Europe/Kyiv", idempotencyKey: "day-26",
    }, sealed: expect.objectContaining({ digest: input.previewDigest }) }));
  });

  it("does not commit an altered edition, forged actor or denied request", async () => {
    const store: PreliminaryPublicationStore = { publish: jest.fn(), reconcile: jest.fn() };
    const useCase = new PublishPreliminarySummaryUseCase(access, store);
    const input = command();
    const changed = await useCase.execute({ ...input, edition: { ...input.edition, title: "Changed" } });
    expect(!changed.ok && changed.error.code).toBe("operation.conflict");
    const forged = await useCase.execute({ ...input, actorId: "other" });
    expect(!forged.ok && forged.error.code).toBe("authorization.denied");
    const denied = await new PublishPreliminarySummaryUseCase({ check: async () => "denied" }, store).execute(input);
    expect(!denied.ok && denied.error.code).toBe("authorization.denied");
    expect(store.publish).not.toHaveBeenCalled();
  });

  it("distinguishes a verified replay from a paused publication", async () => {
    const input = command();
    const store: PreliminaryPublicationStore = { publish: jest.fn()
      .mockResolvedValueOnce({ status: "replayed", receipt: receipt(input.previewDigest) })
      .mockResolvedValueOnce({ status: "paused" }), reconcile: jest.fn() };
    const useCase = new PublishPreliminarySummaryUseCase(access, store);
    const replay = await useCase.execute(input);
    expect(replay.ok && replay.value.status).toBe("replayed");
    const paused = await useCase.execute(input);
    expect(!paused.ok && paused.error.code).toBe("operation.conflict");
  });

  it("preserves unknown commit outcome and reconciles the same scoped key without retry", async () => {
    const input = command();
    const store: PreliminaryPublicationStore = { publish: jest.fn().mockRejectedValue(new Error("lost acknowledgment")),
      reconcile: jest.fn().mockResolvedValue({ status: "committed", receipt: receipt(input.previewDigest) }) };
    const first = await new PublishPreliminarySummaryUseCase(access, store).execute(input);
    expect(first.ok && first.value.status).toBe("unknown");
    const reconciled = await new ReconcilePreliminaryPublicationUseCase(access, store).execute(input);
    expect(reconciled.ok && reconciled.value.status).toBe("committed");
    expect(store.publish).toHaveBeenCalledTimes(1);
    expect(store.reconcile).toHaveBeenCalledWith(expect.objectContaining({
      idempotencyKey: input.idempotencyKey, localDay: input.edition.localDay,
      scope: { tenantId: "tenant", workspaceId: "workspace", interestId: "interest" },
    }));
  });

  it("never exposes an invalid receipt or treats uncertainty as absence", async () => {
    const input = command();
    const store: PreliminaryPublicationStore = { publish: jest.fn().mockResolvedValue({ status: "published",
      receipt: receipt("b".repeat(64)) }), reconcile: jest.fn().mockResolvedValue({ status: "committed",
      receipt: receipt("b".repeat(64)) }) };
    const first = await new PublishPreliminarySummaryUseCase(access, store).execute(input);
    expect(first.ok && first.value.status).toBe("unknown");
    const reconciled = await new ReconcilePreliminaryPublicationUseCase(access, store).execute(input);
    expect(reconciled.ok && reconciled.value.status).toBe("unknown");
    const denied = await new ReconcilePreliminaryPublicationUseCase({ check: async () => "denied" }, store).execute(input);
    expect(!denied.ok && denied.error.code).toBe("authorization.denied");
    expect(store.reconcile).toHaveBeenCalledTimes(1);
  });
});
