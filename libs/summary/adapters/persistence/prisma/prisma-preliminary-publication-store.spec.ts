import { PrismaPreliminaryPublicationStore } from "./prisma-preliminary-publication-store";
import { preliminaryFixture } from "./preliminary-publication.spec-support";

describe("preliminary fixed capability publication store", () => {
  it("submits one immutable complete edition with exact scope and receipt digest", async () => {
    const f = preliminaryFixture();
    expect(await new PrismaPreliminaryPublicationStore(f.client).publish({ key: f.key, sealed: f.sealed }))
      .toEqual({ status: "published", receipt: f.receipt });
    expect(JSON.parse(f.query.mock.calls[0]![1] as string)).toEqual({ ...f.scope, actorId: f.actorId, localDay: f.key.localDay,
      timezone: f.key.timezone, idempotencyKey: f.key.idempotencyKey, action: "publish", edition: f.sealed.edition, digest: f.sealed.digest });
  });

  it("rejects a forged seal or mismatched actor before opening a transaction", async () => {
    const f = preliminaryFixture();
    const store = new PrismaPreliminaryPublicationStore(f.client);
    expect((await store.publish({ key: f.key, sealed: { ...f.sealed, digest: "b".repeat(64) } })).status).toBe("conflict");
    expect((await store.publish({ key: { ...f.key, actorId: f.scope.tenantId }, sealed: f.sealed })).status).toBe("conflict");
    expect(f.transaction).not.toHaveBeenCalled();
  });

  it("does not turn a lost commit acknowledgement into a retry or known absence", async () => {
    const f = preliminaryFixture();
    const store = new PrismaPreliminaryPublicationStore(f.client);
    f.state.loseAcknowledgement = true;
    expect(await store.publish({ key: f.key, sealed: f.sealed })).toEqual({ status: "unknown" });
    expect(f.transaction).toHaveBeenCalledTimes(1);
    f.state.loseAcknowledgement = false;
    f.query.mockResolvedValue([{ result: { status: "committed", receipt: f.receipt } }]);
    expect(await store.reconcile(f.key)).toEqual({ status: "committed", receipt: f.receipt });
    f.query.mockResolvedValue([{ result: { status: "absent" } }]);
    expect(await store.reconcile(f.key)).toEqual({ status: "unknown" });
  });

  it("returns only the minimal withdrawn receipt on publish, reconcile and repeated withdrawal", async () => {
    const f = preliminaryFixture();
    const store = new PrismaPreliminaryPublicationStore(f.client);
    f.query.mockResolvedValue([{ result: { status: "withdrawn", receipt: f.receipt, edition: f.sealed.edition } }]);
    const expected = { status: "withdrawn", receipt: f.receipt };
    expect(await store.publish({ key: f.key, sealed: f.sealed })).toEqual(expected);
    expect(await store.reconcile(f.key)).toEqual(expected);
    expect(await store.withdraw({ actorId: f.actorId, scope: f.scope, publicationId: f.receipt.publicationId })).toEqual(expected);
  });

  it.each(["denied", "unavailable", "conflict"])("preserves a known no-commit result %s", async (status) => {
    const f = preliminaryFixture();
    f.query.mockResolvedValue([{ result: { status } }]);
    expect(await new PrismaPreliminaryPublicationStore(f.client).publish({ key: f.key, sealed: f.sealed })).toEqual({ status });
  });
});
