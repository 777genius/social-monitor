import type { PreliminaryPublicationReader } from "../../application/contracts/preliminary-publication-reader";
import { sealPreliminarySummaryEdition } from "../../domain/value-objects/preliminary-summary-edition";
import { ReadPreliminaryPublicationUseCase } from "./read-preliminary-publication.use-case";

const publicationId = "00000000-0000-7000-8000-000000000001";
const scope = { tenantId: "tenant", workspaceId: "workspace", interestId: "interest" };
const sealed = sealPreliminarySummaryEdition({ schemaVersion: "preliminary-summary-edition-v1", ...scope,
  localDay: "2026-11-26", timezone: "Europe/Kyiv", periodStartedAt: "2026-11-25T22:00:00.000Z",
  periodEndedAt: "2026-11-26T22:00:00.000Z", reviewerId: "editor", reviewedAt: "2026-12-03T12:00:00.000Z",
  provenance: "editorially_prepared_preliminary", assessment: "not_jev_assessed",
  coverage: { status: "incomplete", disclosure: "Synthetic partial coverage." }, title: "Synthetic review",
  claims: [{ text: "Synthetic claim.", supportingLinks: [], citations: [{ feedItemId: "feed", sourceItemId: "source",
    sourceBindingId: "binding", sourceRevisionSha256: "a".repeat(64), url: "https://example.test/article" }] }] });
const observation = { ...scope, feedItemId: "feed", sourceItemId: "source", sourceBindingId: "binding",
  sourceTenantId: "tenant", sourceWorkspaceId: "workspace", sourceItemBindingId: "binding",
  sourceRevisionSha256: "a".repeat(64), canonicalUrl: "https://example.test/article",
  visibility: "visible" as const, feedPublishedAt: "2026-11-26T00:00:00.000000Z" };
const available = () => ({ status: "available" as const, publicationId, digest: sealed.digest,
  provenance: "editorially_prepared_preliminary" as const, edition: sealed.edition, observations: [observation] });
const input = () => ({ actorId: "reader", scope: { ...scope }, publicationId });

describe("read preliminary publication", () => {
  it("returns an explicitly preliminary edition to a currently authorized reader", async () => {
    const access = { check: jest.fn().mockResolvedValue("allowed") };
    const reader: PreliminaryPublicationReader = { read: jest.fn().mockResolvedValue(available()) };
    const result = await new ReadPreliminaryPublicationUseCase(access, reader).execute(input());
    expect(result.ok && result.value).toEqual({ kind: "published_preliminary", publicationId,
      digest: sealed.digest, edition: sealed.edition });
    expect(access.check).toHaveBeenCalledTimes(2);
    expect(reader.read).toHaveBeenCalledWith(input());
  });

  it("does not expose data after access is denied or revoked during the read", async () => {
    const access = { check: jest.fn().mockResolvedValueOnce("allowed").mockResolvedValueOnce("denied") };
    const reader: PreliminaryPublicationReader = { read: jest.fn().mockResolvedValue(available()) };
    const result = await new ReadPreliminaryPublicationUseCase(access, reader).execute(input());
    expect(!result.ok && result.error.code).toBe("authorization.denied");
    access.check.mockReset().mockResolvedValue("denied");
    await new ReadPreliminaryPublicationUseCase(access, reader).execute(input());
    expect(reader.read).toHaveBeenCalledTimes(1);
  });

  it.each(["scope", "digest", "provenance", "revoked", "publication"])(
    "fails closed on changed %s", async (change) => {
      const value = available();
      const altered = change === "scope" ? { ...value, edition: { ...value.edition, workspaceId: "other" } }
        : change === "digest" ? { ...value, digest: "b".repeat(64) }
        : change === "provenance" ? { ...value, provenance: "generated" }
        : change === "revoked" ? { ...value, observations: [{ ...observation, visibility: "hidden" }] }
        : { ...value, publicationId: "00000000-0000-7000-8000-000000000002" };
      const reader: PreliminaryPublicationReader = { read: jest.fn().mockResolvedValue(altered) };
      const result = await new ReadPreliminaryPublicationUseCase({ check: async () => "allowed" }, reader).execute(input());
      expect(result.ok).toBe(false);
    },
  );

  it("requires authorization even for an absent result and snapshots the requested scope", async () => {
    let release!: () => void;
    const wait = new Promise<void>((resolve) => { release = resolve; });
    const access = { check: jest.fn().mockImplementationOnce(async () => { await wait; return "allowed"; })
      .mockResolvedValueOnce("allowed") };
    const reader: PreliminaryPublicationReader = { read: jest.fn().mockResolvedValue({ status: "absent" }) };
    const request = input();
    const pending = new ReadPreliminaryPublicationUseCase(access, reader).execute(request);
    request.scope.workspaceId = "changed";
    release();
    const result = await pending;
    expect(result.ok && result.value).toBeNull();
    expect(reader.read).toHaveBeenCalledWith(input());
  });
});
