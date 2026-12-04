import { CleanupPreliminaryPublicationsUseCase } from "./cleanup-preliminary-publications.use-case";

describe("preliminary cleanup use case", () => {
  it("exposes a typed failure so a separate cleanup task can still run", async () => {
    const useCase = new CleanupPreliminaryPublicationsUseCase({ cleanup: async () => { throw new Error("database unavailable"); } });
    const result = await useCase.execute();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("external.dependency_unavailable");
  });
});
