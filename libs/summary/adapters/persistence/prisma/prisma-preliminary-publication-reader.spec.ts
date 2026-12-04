import { PrismaPreliminaryPublicationReader } from "./prisma-preliminary-publication-reader";
import { preliminaryFixture, preliminaryTestId } from "./preliminary-publication.spec-support";

const available = (f: ReturnType<typeof preliminaryFixture>) => ({ status: "available", publicationId: f.receipt.publicationId,
  digest: f.sealed.digest, provenance: f.receipt.provenance, edition: f.sealed.edition, observations: f.observations });

describe("native preliminary publication reader boundary", () => {
  it("accepts another current viewer and older contextual citations", async () => {
    const f = preliminaryFixture();
    f.query.mockResolvedValue([{ result: available(f) }]);
    const result = await new PrismaPreliminaryPublicationReader(f.client).read({
      actorId: preliminaryTestId(9), scope: f.scope, publicationId: f.receipt.publicationId,
    });
    expect(result.status).toBe("available");
    expect(f.transaction.mock.calls[0]![1]).toEqual({ isolationLevel: "ReadCommitted", timeout: 10_000, maxWait: 5_000 });
    expect(f.query.mock.calls[0]![0]).toBe("SELECT public.reader_preliminary_read($1::jsonb) AS result");
  });

  it.each(["different source revision", "wrong interest", "wrong day", "changed body", "missing observation"])(
    "rejects an inconsistent database result: %s", async (condition) => {
      const f = preliminaryFixture();
      const result: Record<string, unknown> = available(f);
      if (condition === "different source revision") result.observations = [{ ...f.observations[0], sourceRevisionSha256: "b".repeat(64) }];
      if (condition === "wrong interest") result.edition = { ...f.sealed.edition, interestId: preliminaryTestId(99) };
      if (condition === "changed body") result.edition = { ...f.sealed.edition, title: "Changed" };
      if (condition === "missing observation") result.observations = [];
      f.query.mockResolvedValue([{ result }]);
      expect((await new PrismaPreliminaryPublicationReader(f.client).readDay({ actorId: f.actorId, scope: f.scope,
        localDay: condition === "wrong day" ? "2026-11-27" : f.key.localDay, timezone: f.key.timezone })).status).toBe("unavailable");
    },
  );

  it("preserves a current ACL refusal without returning body", async () => {
    const f = preliminaryFixture();
    f.query.mockResolvedValue([{ result: { status: "denied", edition: f.sealed.edition } }]);
    expect(await new PrismaPreliminaryPublicationReader(f.client).read({ actorId: f.actorId, scope: f.scope,
      publicationId: f.receipt.publicationId })).toEqual({ status: "denied" });
  });
});
