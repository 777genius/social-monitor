import { WithdrawPreliminaryPublicationUseCase } from "./withdraw-preliminary-publication.use-case";

const id = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const input = { actorId: id(1), publicationId: id(2), scope: { tenantId: id(3), workspaceId: id(4), interestId: id(5) } };

describe("preliminary withdrawal", () => {
  it("does not call the writer after current authorization refuses", async () => {
    const store = { withdraw: jest.fn() };
    const result = await new WithdrawPreliminaryPublicationUseCase({ check: async () => "denied" }, store).execute(input);
    expect(result.ok).toBe(false);
    expect(store.withdraw).not.toHaveBeenCalled();
  });
  it("preserves an unknown outcome when a withdrawal acknowledgement is lost", async () => {
    const useCase = new WithdrawPreliminaryPublicationUseCase({ check: async () => "allowed" },
      { withdraw: async () => { throw new Error("lost acknowledgement"); } });
    expect(await useCase.execute(input)).toMatchObject({ ok: true, value: { status: "unknown" } });
  });
});
