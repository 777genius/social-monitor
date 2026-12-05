import { randomUUID } from "node:crypto";
import { tenantId, workspaceId } from "@social-monitor/shared-kernel";
import { AuditReaderPostAssessmentsUseCase } from "./audit-reader-post-assessments.use-case";

describe("bounded selected-interest assessment audit", () => {
  const window = () => ({ tenantId: tenantId(randomUUID()), workspaceId: workspaceId(randomUUID()), interestId: String(randomUUID()),
    startedAt: new Date("2026-11-26T00:00:00Z"), endedAt: new Date("2026-11-27T00:00:00Z") });
  it.each(["invalid-scope", "invalid-interest", "invalid-date", "reverse", "too-long"])("refuses %s before catalog access", async condition => {
    const audit = jest.fn(), input = window();
    if (condition === "invalid-scope") input.workspaceId = workspaceId("invalid");
    if (condition === "invalid-interest") input.interestId = "bad";
    if (condition === "invalid-date") input.startedAt = new Date("invalid");
    if (condition === "reverse") input.endedAt = input.startedAt;
    if (condition === "too-long") input.endedAt = new Date("2027-01-01T00:00:00Z");
    expect(await new AuditReaderPostAssessmentsUseCase({ audit }).execute(input))
      .toMatchObject({ ok: false, error: { code: "validation.failed" } });
    expect(audit).not.toHaveBeenCalled();
  });
  it("captures the exact requested scope/window and translates unavailable infrastructure without raw details", async () => {
    const input = window();
    const audit = jest.fn().mockRejectedValue(new Error("synthetic private infrastructure diagnostic"));
    const pending = new AuditReaderPostAssessmentsUseCase({ audit }).execute(input);
    input.startedAt.setUTCFullYear(2000);
    input.interestId = randomUUID();
    expect(await pending).toMatchObject({ ok: false, error: { code: "external.dependency_unavailable", message: "Assessment audit is unavailable" } });
    expect(audit.mock.calls[0]?.[0].startedAt.toISOString()).toBe("2026-11-26T00:00:00.000Z");
    expect(audit.mock.calls[0]?.[0].interestId).not.toBe(input.interestId);
  });
});
