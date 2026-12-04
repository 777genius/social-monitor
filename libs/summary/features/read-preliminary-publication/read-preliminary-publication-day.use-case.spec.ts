import { sealPreliminarySummaryEdition } from "../../domain/value-objects/preliminary-summary-edition";
import { ReadPreliminaryPublicationDayUseCase } from "./read-preliminary-publication-day.use-case";

const publicationId = "00000000-0000-7000-8000-000000000001";
const scope = { tenantId: "tenant", workspaceId: "workspace", interestId: "interest" };
const sealed = sealPreliminarySummaryEdition({ schemaVersion: "preliminary-summary-edition-v1", ...scope,
  localDay: "2026-11-26", timezone: "Europe/Kyiv", periodStartedAt: "2026-11-25T22:00:00.000Z",
  periodEndedAt: "2026-11-26T22:00:00.000Z", reviewerId: "editor", reviewedAt: "2026-12-03T12:00:00.000Z",
  provenance: "editorially_prepared_preliminary", assessment: "not_jev_assessed",
  coverage: { status: "incomplete", disclosure: "Synthetic partial coverage." }, title: "Synthetic",
  claims: [{ text: "Synthetic claim.", supportingLinks: [], citations: [{ feedItemId: "feed", sourceItemId: "source",
    sourceBindingId: "binding", sourceRevisionSha256: "a".repeat(64), url: "https://example.test/article" }] }] });
const observation = { ...scope, feedItemId: "feed", sourceItemId: "source", sourceBindingId: "binding",
  sourceTenantId: "tenant", sourceWorkspaceId: "workspace", sourceItemBindingId: "binding",
  sourceRevisionSha256: "a".repeat(64), canonicalUrl: "https://example.test/article",
  visibility: "visible" as const, feedPublishedAt: "2026-11-26T00:00:00.000000Z" };
const available = () => ({ status: "available" as const, publicationId, digest: sealed.digest,
  provenance: "editorially_prepared_preliminary" as const, edition: sealed.edition, observations: [observation] });
const input = () => ({ actorId: "reader", scope: { ...scope }, localDay: "2026-11-26", timezone: "Europe/Kyiv" });

describe("read preliminary publication by local day", () => {
  it("returns the exact day with preliminary provenance and rechecks access", async () => {
    const access = { check: jest.fn().mockResolvedValue("allowed") };
    const reader = { readDay: jest.fn().mockResolvedValue(available()) };
    const result = await new ReadPreliminaryPublicationDayUseCase(access, reader).execute(input());
    expect(result.ok && result.value).toEqual({ kind: "published_preliminary", publicationId,
      digest: sealed.digest, edition: sealed.edition });
    expect(reader.readDay).toHaveBeenCalledWith(input());
    expect(access.check).toHaveBeenCalledTimes(2);
  });

  it.each([{ localDay: "2026-02-30" }, { timezone: "Not/AZone" }])("rejects invalid request %o", async (bad) => {
    const reader = { readDay: jest.fn() };
    const result = await new ReadPreliminaryPublicationDayUseCase({ check: async () => "allowed" }, reader)
      .execute({ ...input(), ...bad });
    expect(!result.ok && result.error.code).toBe("validation.failed");
    expect(reader.readDay).not.toHaveBeenCalled();
  });

  it("fails closed for a wrong day, changed source or access revoked during the read", async () => {
    const reader = { readDay: jest.fn().mockResolvedValue(available()) };
    const access = { check: jest.fn().mockResolvedValue("allowed") };
    const useCase = new ReadPreliminaryPublicationDayUseCase(access, reader);
    expect((await useCase.execute({ ...input(), localDay: "2026-11-27" })).ok).toBe(false);
    reader.readDay.mockResolvedValue({ ...available(), observations: [{ ...observation, visibility: "hidden" }] });
    expect((await useCase.execute(input())).ok).toBe(false);
    reader.readDay.mockResolvedValue(available());
    access.check.mockReset().mockResolvedValueOnce("allowed").mockResolvedValueOnce("denied");
    const revoked = await useCase.execute(input());
    expect(!revoked.ok && revoked.error.code).toBe("authorization.denied");
  });

  it("does not coerce an ill-typed publication identifier from a reader", async () => {
    const reader = { readDay: jest.fn().mockResolvedValue({ ...available(),
      publicationId: { toString: () => publicationId } }) };
    const result = await new ReadPreliminaryPublicationDayUseCase({ check: async () => "allowed" }, reader).execute(input());
    expect(result.ok).toBe(false);
  });
});
