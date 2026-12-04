import type { PreliminarySummarySourceObservation } from "../../domain/services/preliminary-summary-source-check";
import { ReadPreliminarySourceReferencesUseCase } from "./read-preliminary-source-references.use-case";

const uuid = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const actorId = uuid(1);
const scope = { tenantId: uuid(2), workspaceId: uuid(3), interestId: uuid(4) };
const observation = (feedItemId = uuid(5)): PreliminarySummarySourceObservation => ({
  ...scope, feedItemId, sourceItemId: uuid(6), sourceBindingId: uuid(7),
  sourceTenantId: scope.tenantId, sourceWorkspaceId: scope.workspaceId, sourceItemBindingId: uuid(7),
  sourceRevisionSha256: "a".repeat(64), canonicalUrl: "https://example.com/article", visibility: "visible",
  feedPublishedAt: "2026-10-01T00:00:00.000000Z",
});
const command = () => ({ actorId, scope: { ...scope }, feedItemIds: [uuid(5)] });
const dependencies = (observations = [observation()]) => ({
  access: { check: jest.fn().mockResolvedValue("allowed") },
  sources: { read: jest.fn().mockResolvedValue({ status: "available", observations }) },
});

describe("current preliminary source references", () => {
  it("returns only exact citation fields in requested order after both current access checks", async () => {
    const { access, sources } = dependencies([observation(uuid(8)), observation()]);
    const result = await new ReadPreliminarySourceReferencesUseCase(access, sources)
      .execute({ ...command(), feedItemIds: [uuid(5), uuid(8)] });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toEqual({ kind: "preliminary_source_references", references: [uuid(5), uuid(8)].map(
        (feedItemId) => ({ feedItemId, sourceItemId: uuid(6), sourceBindingId: uuid(7),
          sourceRevisionSha256: "a".repeat(64), url: "https://example.com/article" }),
      ) });
      expect(Object.isFrozen(result.value.references)).toBe(true);
      expect(Object.isFrozen(result.value.references[0])).toBe(true);
    }
    expect(access.check).toHaveBeenCalledTimes(2);
    expect(sources.read).toHaveBeenCalledWith({ actorId, scope, feedItemIds: [uuid(5), uuid(8)] });
  });

  it.each([
    { name: "empty", feedItemIds: [] },
    { name: "duplicate", feedItemIds: [uuid(5), uuid(5)] },
    { name: "invalid identity", feedItemIds: ["invalid"] },
    { name: "too large", feedItemIds: Array.from({ length: 101 }, (_, i) => uuid(i + 10)) },
    { name: "sparse", feedItemIds: Array<string>(1) },
  ])("rejects a $name requested set before reading source data", async ({ feedItemIds }) => {
    const { access, sources } = dependencies();
    const result = await new ReadPreliminarySourceReferencesUseCase(access, sources)
      .execute({ ...command(), feedItemIds });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("validation.failed");
    expect(access.check).not.toHaveBeenCalled();
    expect(sources.read).not.toHaveBeenCalled();
  });

  it.each(["actorId", "tenantId", "workspaceId", "interestId"])("rejects invalid %s before reading", async (field) => {
    const input = command();
    if (field === "actorId") input.actorId = "invalid";
    else input.scope[field as keyof typeof scope] = "invalid";
    const { access, sources } = dependencies();
    const result = await new ReadPreliminarySourceReferencesUseCase(access, sources).execute(input);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("validation.failed");
    expect(access.check).not.toHaveBeenCalled();
    expect(sources.read).not.toHaveBeenCalled();
  });

  it.each([
    { name: "missing", rows: [] },
    { name: "extra", rows: [observation(), observation(uuid(8))] },
    { name: "wrong feed", rows: [observation(uuid(8))] },
    { name: "other interest", rows: [{ ...observation(), interestId: uuid(9) }] },
    { name: "other source workspace", rows: [{ ...observation(), sourceWorkspaceId: uuid(9) }] },
    { name: "changed binding", rows: [{ ...observation(), sourceItemBindingId: uuid(9) }] },
    { name: "hidden", rows: [{ ...observation(), visibility: "hidden" as const }] },
    { name: "invalid revision", rows: [{ ...observation(), sourceRevisionSha256: "bad" }] },
    { name: "invalid identity", rows: [{ ...observation(), sourceItemId: "bad" }] },
    { name: "unsafe link", rows: [{ ...observation(), canonicalUrl: "https://127.0.0.1/private" }] },
  ])("refuses the entire set for $name", async ({ rows }) => {
    const { access, sources } = dependencies(rows);
    const result = await new ReadPreliminarySourceReferencesUseCase(access, sources).execute(command());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("operation.conflict");
  });

  it("does not accept duplicate observations in place of a missing requested source", async () => {
    const { access, sources } = dependencies([observation(), observation()]);
    const result = await new ReadPreliminarySourceReferencesUseCase(access, sources)
      .execute({ ...command(), feedItemIds: [uuid(5), uuid(8)] });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("operation.conflict");
  });

  it("denies before the source read and after an in-flight membership revocation", async () => {
    const { access, sources } = dependencies();
    access.check.mockResolvedValueOnce("denied");
    const useCase = new ReadPreliminarySourceReferencesUseCase(access, sources);
    const denied = await useCase.execute(command());
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error.code).toBe("authorization.denied");
    expect(sources.read).not.toHaveBeenCalled();
    access.check.mockResolvedValueOnce("allowed").mockResolvedValueOnce("denied");
    const revoked = await useCase.execute(command());
    expect(revoked.ok).toBe(false);
    if (!revoked.ok) expect(revoked.error.code).toBe("authorization.denied");
  });

  it("snapshots the request before awaiting and never includes dependency details", async () => {
    const input = command();
    const { access, sources } = dependencies();
    access.check.mockImplementationOnce(async () => {
      input.scope.interestId = uuid(9);
      input.feedItemIds[0] = uuid(9);
      return "allowed";
    });
    const useCase = new ReadPreliminarySourceReferencesUseCase(access, sources);
    expect((await useCase.execute(input)).ok).toBe(true);
    expect(sources.read).toHaveBeenCalledWith({ actorId, scope, feedItemIds: [uuid(5)] });
    sources.read.mockRejectedValueOnce(new Error("private dependency detail"));
    const unavailable = await useCase.execute(command());
    expect(unavailable.ok).toBe(false);
    if (!unavailable.ok) {
      expect(unavailable.error.code).toBe("external.dependency_unavailable");
      expect(unavailable.error.message).not.toContain("private dependency detail");
    }
    sources.read.mockResolvedValueOnce({ status: "unavailable" });
    const missing = await useCase.execute(command());
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe("external.dependency_unavailable");
  });
});
