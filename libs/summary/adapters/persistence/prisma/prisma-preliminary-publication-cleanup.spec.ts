import { PrismaPreliminaryPublicationCleanup } from "./prisma-preliminary-publication-cleanup";
import { preliminaryFixture, preliminaryTestId } from "./preliminary-publication.spec-support";

describe("bounded preliminary payload cleanup", () => {
  it("keeps its own cursor, advances only after commit and wraps after the last page", async () => {
    const f = preliminaryFixture();
    const cleanup = new PrismaPreliminaryPublicationCleanup(f.client);
    f.query.mockResolvedValue([{ result: { scanned: 100, erased: 12, cursor: preliminaryTestId(50) } }]);
    f.state.loseAcknowledgement = true;
    await expect(cleanup.cleanup()).rejects.toThrow("Lost commit acknowledgement");
    f.state.loseAcknowledgement = false;
    expect(await cleanup.cleanup()).toEqual({ scanned: 100, erased: 12 });
    expect(f.query.mock.calls[1]![1]).toBeNull();
    f.query.mockResolvedValue([{ result: { scanned: 4, erased: 4, cursor: null } }]);
    expect(await cleanup.cleanup()).toEqual({ scanned: 4, erased: 4 });
    expect(f.query.mock.calls[2]![1]).toBe(preliminaryTestId(50));
    await cleanup.cleanup();
    expect(f.query.mock.calls[3]![1]).toBeNull();
  });

  it("fails closed on an impossible page without changing its cursor", async () => {
    const f = preliminaryFixture();
    f.query.mockResolvedValue([{ result: { scanned: 101, erased: 101, cursor: preliminaryTestId(50) } }]);
    const cleanup = new PrismaPreliminaryPublicationCleanup(f.client);
    await expect(cleanup.cleanup()).rejects.toThrow("Invalid preliminary cleanup response");
    f.query.mockResolvedValue([{ result: { scanned: 0, erased: 0, cursor: null } }]);
    expect(await cleanup.cleanup()).toEqual({ scanned: 0, erased: 0 });
    expect(f.query.mock.calls[1]![1]).toBeNull();
  });
});
