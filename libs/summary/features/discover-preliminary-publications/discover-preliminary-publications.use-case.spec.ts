import { ReadPreliminaryPublicationDayUseCase } from "../read-preliminary-publication/read-preliminary-publication-day.use-case";
import { DiscoverPreliminaryPublicationsUseCase } from "./discover-preliminary-publications.use-case";
import { discoveryFixture, discoveryTestId } from "./discover-preliminary-publications.spec-support";

// Unit evidence for proof composition, not production native SQL qualification.
describe("published preliminary address discovery", () => {
  const setup = () => {
    const f = discoveryFixture();
    const candidates = { read: jest.fn().mockResolvedValue({ status: "available", interestIds: [f.interestId] }) };
    const reader = { readDay: jest.fn().mockResolvedValue(f.available) };
    const access = { check: jest.fn().mockResolvedValue("allowed") };
    const useCase = new DiscoverPreliminaryPublicationsUseCase(candidates, new ReadPreliminaryPublicationDayUseCase(access, reader));
    return { ...f, candidates, reader, access, useCase };
  };

  it("returns only an exact minimal address after the real day use case validates its proof", async () => {
    const f = setup();
    expect(await f.useCase.execute(f.input)).toEqual({ ok: true, value: [{ interestId: f.interestId,
      publicationId: f.publicationId, localDay: f.input.localDay, timezone: f.input.timezone, digest: f.edition.digest }] });
    expect(f.candidates.read).toHaveBeenCalledWith(f.scope);
    expect(f.reader.readDay).toHaveBeenCalledWith({ ...f.input, scope: { ...f.scope, interestId: f.interestId } });
    expect(f.access.check).toHaveBeenCalledTimes(2);
  });

  it("skips absent days and supports exactly twenty active candidates", async () => {
    const f = setup();
    f.candidates.read.mockResolvedValue({ status: "available", interestIds: Array.from({ length: 20 }, (_, n) => discoveryTestId(n + 30)) });
    f.reader.readDay.mockResolvedValue({ status: "absent" });
    expect(await f.useCase.execute(f.input)).toEqual({ ok: true, value: [] });
    expect(f.reader.readDay).toHaveBeenCalledTimes(20);
  });

  it("refuses overflow before reading any publication", async () => {
    const f = setup();
    f.candidates.read.mockResolvedValue({ status: "available", interestIds: Array.from({ length: 21 }, (_, n) => discoveryTestId(n + 30)) });
    expect(await f.useCase.execute(f.input)).toMatchObject({ ok: false, error: { code: "validation.failed" } });
    expect(f.reader.readDay).not.toHaveBeenCalled();
  });

  it.each([{ localDay: "2026-02-30" }, { localDay: " 2026-11-26" }, { timezone: "" },
    { timezone: "Not/AZone" }, { timezone: " Europe/Kyiv" }, { actorId: "reader" }])(
    "rejects malformed discovery before inventory access: %o", async (bad) => {
      const f = setup();
      expect(await f.useCase.execute({ ...f.input, ...bad })).toMatchObject({ ok: false, error: { code: "validation.failed" } });
      expect(f.candidates.read).not.toHaveBeenCalled();
    },
  );

  it.each(["denied", "unavailable", "wrong-day", "wrong-interest", "wrong-digest", "wrong-provenance", "hidden-source"])(
    "refuses addresses when the exact-day reader cannot prove availability: %s", async (condition) => {
      const f = setup();
      let value: unknown = f.available;
      if (condition === "denied" || condition === "unavailable") value = { status: condition };
      if (condition === "wrong-day") value = { ...f.available, edition: { ...f.available.edition, localDay: "2026-11-27" } };
      if (condition === "wrong-interest") value = { ...f.available, edition: { ...f.available.edition, interestId: discoveryTestId(90) } };
      if (condition === "wrong-digest") value = { ...f.available, digest: "b".repeat(64) };
      if (condition === "wrong-provenance") value = { ...f.available, provenance: "generated" };
      if (condition === "hidden-source") value = { ...f.available, observations: [{ ...f.observations[0], visibility: "hidden" }] };
      f.reader.readDay.mockResolvedValue(value);
      expect(await f.useCase.execute(f.input)).toMatchObject({ ok: false, error: {
        code: condition === "denied" ? "authorization.denied" : "external.dependency_unavailable",
      } });
    },
  );

  it("refuses all pointers after a later membership revocation", async () => {
    const f = setup();
    f.candidates.read.mockResolvedValue({ status: "available", interestIds: [f.interestId, discoveryTestId(90)] });
    f.access.check.mockResolvedValueOnce("allowed").mockResolvedValueOnce("allowed").mockResolvedValue("denied");
    expect(await f.useCase.execute(f.input)).toMatchObject({ ok: false, error: { code: "authorization.denied" } });
    expect(f.reader.readDay).toHaveBeenCalledTimes(1);
  });

  it.each([["bad-id"], [discoveryTestId(3), discoveryTestId(3)]])("refuses malformed internal inventory %o", async (...ids) => {
    const f = setup();
    f.candidates.read.mockResolvedValue({ status: "available", interestIds: ids });
    expect(await f.useCase.execute(f.input)).toMatchObject({ ok: false, error: { code: "external.dependency_unavailable" } });
    expect(f.reader.readDay).not.toHaveBeenCalled();
  });
});
