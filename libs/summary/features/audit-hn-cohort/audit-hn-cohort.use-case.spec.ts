import { tenantId, workspaceId } from "@social-monitor/shared-kernel";
import { AuditHnCohortUseCase } from "./audit-hn-cohort.use-case";

const scope = { tenantId: tenantId("11111111-1111-4111-8111-111111111111"), workspaceId: workspaceId("22222222-2222-4222-8222-222222222222") };
const input = () => ({ interestId: "33333333-3333-4333-8333-333333333333", sourceBindingId: "44444444-4444-4444-8444-444444444444",
  scanPolicyId: "55555555-5555-4555-8555-555555555555", startedAt: "2026-10-15T00:00:00Z", endedAt: "2026-10-16T00:00:00Z",
  expectedBindingConfigSha256: "a".repeat(64), candidates: [{ externalId: "hn:42", publishedAt: "2026-10-15T12:00:00Z", observedExternalUrl: null as string | null }] });

describe("HN cohort bounded private application input", () => {
  it.each(["duplicate", "zero-id", "unsafe-id", "201-items", "outside-window", "invalid-date", "long-window", "credentials", "control-url", "url-bytes", "non-http", "body-bytes", "extra-provider-payload"])(
    "refuses %s before catalog access without reflecting input", async kind => {
      const body = input(), candidate = body.candidates[0]!;
      if (kind === "duplicate") body.candidates.push({ ...candidate });
      if (kind === "zero-id") candidate.externalId = "hn:0";
      if (kind === "unsafe-id") candidate.externalId = "hn:9007199254740992";
      if (kind === "201-items") body.candidates = Array.from({ length: 201 }, (_, n) => ({ ...candidate, externalId: `hn:${n + 1}` }));
      if (kind === "outside-window") candidate.publishedAt = body.endedAt;
      if (kind === "invalid-date") candidate.publishedAt = "2026-02-31T12:00:00Z";
      if (kind === "long-window") body.endedAt = "2026-10-23T00:00:00Z";
      if (kind === "credentials") candidate.observedExternalUrl = "https://user:synthetic@example.test/private";
      if (kind === "control-url") candidate.observedExternalUrl = "https://example.test/\nprivate";
      if (kind === "url-bytes") candidate.observedExternalUrl = `https://example.test/${"я".repeat(4096)}`;
      if (kind === "non-http") candidate.observedExternalUrl = "file:///synthetic";
      if (kind === "body-bytes") body.candidates = Array.from({ length: 10 }, (_, n) => ({ ...candidate, externalId: `hn:${n + 1}`, observedExternalUrl: `https://example.test/${"a".repeat(7000)}` }));
      if (kind === "extra-provider-payload") Object.assign(candidate, { title: "private-synthetic-title" });
      const catalog = { audit: jest.fn() };
      const result = await new AuditHnCohortUseCase(catalog).execute(scope, body);
      expect(result).toMatchObject({ ok: false, error: { code: "validation.failed", message: "Invalid HN cohort audit input" } });
      expect(catalog.audit).not.toHaveBeenCalled();
    },
  );

  it("freezes an independent candidate snapshot before crossing an asynchronous catalog boundary", async () => {
    const body = input();
    const audit = jest.fn(async query => { body.candidates[0]!.externalId = "hn:99";
      expect(query.candidates[0].externalId).toBe("hn:42");
      expect(Object.isFrozen(query.candidates[0])).toBe(true);
      throw new Error("private synthetic exception"); });
    const result = await new AuditHnCohortUseCase({ audit }).execute(scope, body);
    expect(result).toMatchObject({ ok: false, error: { code: "external.dependency_unavailable", message: "HN cohort audit is unavailable" } });
  });
});
