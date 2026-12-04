import type {
  PreliminarySummaryPreviewAccess,
  PreliminarySummaryPreviewSources,
} from "../../application/contracts/preliminary-summary-preview-access";
import type { PreliminarySummarySourceObservation } from "../../domain/services/preliminary-summary-source-check";
import type { PreliminarySummaryEdition } from "../../domain/value-objects/preliminary-summary-edition";
import { PreviewPreliminarySummaryUseCase } from "./preview-preliminary-summary.use-case";

const edition = (): PreliminarySummaryEdition => ({
  schemaVersion: "preliminary-summary-edition-v1",
  tenantId: "tenant", workspaceId: "workspace", interestId: "interest",
  localDay: "2026-11-26", timezone: "Europe/Kyiv",
  periodStartedAt: "2026-11-25T22:00:00.000Z", periodEndedAt: "2026-11-26T22:00:00.000Z",
  reviewerId: "editor", reviewedAt: "2026-12-03T12:00:00.000Z",
  provenance: "editorially_prepared_preliminary", assessment: "not_jev_assessed",
  coverage: { status: "incomplete", disclosure: "Some sources unavailable." },
  title: "Daily review",
  claims: [{ text: "A source reports a change.", supportingLinks: [], citations: [{
    feedItemId: "feed", sourceItemId: "source", sourceBindingId: "binding",
    sourceRevisionSha256: "a".repeat(64), url: "https://example.com/article",
  }] }],
});

const observation = (): PreliminarySummarySourceObservation => ({
  tenantId: "tenant", workspaceId: "workspace", interestId: "interest",
  feedItemId: "feed", sourceItemId: "source", sourceBindingId: "binding",
  sourceTenantId: "tenant", sourceWorkspaceId: "workspace", sourceItemBindingId: "binding",
  sourceRevisionSha256: "a".repeat(64), canonicalUrl: "https://example.com/article",
  visibility: "visible", feedPublishedAt: "2026-11-26T00:00:00.000000Z",
});

describe("preliminary summary preview", () => {
  it("rechecks scoped access after a coherent source read and returns a sealed preview", async () => {
    const access: PreliminarySummaryPreviewAccess = { check: jest.fn().mockResolvedValue("allowed") };
    const sources: PreliminarySummaryPreviewSources = { read: jest.fn().mockResolvedValue({
      status: "available", observations: [observation()],
    }) };
    const result = await new PreviewPreliminarySummaryUseCase(access, sources)
      .execute({ actorId: "editor", edition: edition() });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.kind).toBe("preliminary_preview");
      expect(result.value.edition.assessment).toBe("not_jev_assessed");
      expect(result.value.digest).toMatch(/^[a-f0-9]{64}$/u);
    }
    expect(access.check).toHaveBeenCalledTimes(2);
    expect(sources.read).toHaveBeenCalledWith({
      actorId: "editor",
      scope: { tenantId: "tenant", workspaceId: "workspace", interestId: "interest" },
      feedItemIds: ["feed"],
    });
  });

  it("does not read sources without current authorization or with a forged reviewer", async () => {
    const sources: PreliminarySummaryPreviewSources = { read: jest.fn() };
    const access: PreliminarySummaryPreviewAccess = { check: jest.fn().mockResolvedValue("denied") };
    const useCase = new PreviewPreliminarySummaryUseCase(access, sources);
    for (const actorId of ["other", "editor"]) {
      const result = await useCase.execute({ actorId, edition: edition() });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe("authorization.denied");
    }
    expect(sources.read).not.toHaveBeenCalled();
    expect(access.check).toHaveBeenCalledTimes(1);
  });

  it("rejects changed source state and revoked access before returning content", async () => {
    const access: PreliminarySummaryPreviewAccess = { check: jest.fn()
      .mockResolvedValueOnce("allowed").mockResolvedValueOnce("denied") };
    const sources: PreliminarySummaryPreviewSources = { read: jest.fn().mockResolvedValue({
      status: "available", observations: [observation()],
    }) };
    const revoked = await new PreviewPreliminarySummaryUseCase(access, sources)
      .execute({ actorId: "editor", edition: edition() });
    expect(revoked.ok).toBe(false);
    if (!revoked.ok) expect(revoked.error.code).toBe("authorization.denied");
    const staleSources: PreliminarySummaryPreviewSources = { read: jest.fn().mockResolvedValue({
      status: "available", observations: [{ ...observation(), sourceRevisionSha256: "b".repeat(64) }],
    }) };
    const stale = await new PreviewPreliminarySummaryUseCase({ check: async () => "allowed" }, staleSources)
      .execute({ actorId: "editor", edition: edition() });
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error.code).toBe("operation.conflict");
  });

  it("fails closed without exposing dependency errors or malformed editions", async () => {
    const sources: PreliminarySummaryPreviewSources = { read: jest.fn() };
    const access: PreliminarySummaryPreviewAccess = { check: async () => { throw new Error("private detail"); } };
    const useCase = new PreviewPreliminarySummaryUseCase(access, sources);
    const failure = await useCase.execute({ actorId: "editor", edition: edition() });
    expect(failure.ok).toBe(false);
    if (!failure.ok) {
      expect(failure.error.code).toBe("external.dependency_unavailable");
      expect(failure.error.message).not.toContain("private detail");
    }
    const invalid = await useCase.execute({ actorId: "editor", edition: { ...edition(), claims: [] } });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.error.code).toBe("validation.failed");
    expect(sources.read).not.toHaveBeenCalled();
  });

  it("seals the edition before awaiting access, preventing caller mutation from changing the preview", async () => {
    let release: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    let checks = 0;
    const access: PreliminarySummaryPreviewAccess = { check: async () => {
      checks += 1;
      if (checks === 1) await pending;
      return "allowed";
    } };
    const sources: PreliminarySummaryPreviewSources = { read: async () => ({
      status: "available", observations: [observation()],
    }) };
    const draft = edition();
    const execution = new PreviewPreliminarySummaryUseCase(access, sources)
      .execute({ actorId: "editor", edition: draft });
    (draft as { title: string }).title = "Mutated while awaiting";
    release!();
    const result = await execution;
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.edition.title).toBe("Daily review");
  });
});
