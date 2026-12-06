import { tenantId, workspaceId } from "@social-monitor/shared-kernel";
import type { HnCohortAuditQuery } from "../../application/contracts/hn-cohort-audit";
import type { HnCohortAuditReport } from "../../domain/hn-cohort-audit";
import { AuditHnCohortUseCase } from "./audit-hn-cohort.use-case";

const scope = { tenantId: tenantId("11111111-1111-4111-8111-111111111111"), workspaceId: workspaceId("22222222-2222-4222-8222-222222222222") };
const input = () => ({ interestId: "33333333-3333-4333-8333-333333333333", sourceBindingId: "44444444-4444-4444-8444-444444444444",
  scanPolicyId: "55555555-5555-4555-8555-555555555555", startedAt: "2026-10-15T00:00:00Z", endedAt: "2026-10-16T00:00:00Z",
  expectedBindingConfigSha256: "a".repeat(64), candidates: [{ externalId: "hn:42", publishedAt: "2026-10-15T12:00:00Z", observedExternalUrl: null as string | null }] });
const catalogFixture = () => ({ audit: jest.fn<Promise<HnCohortAuditReport>, [HnCohortAuditQuery]>()
  .mockRejectedValue(new Error("private synthetic catalog exception")) });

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
    const catalog = catalogFixture();
    catalog.audit.mockImplementation(async () => {
      body.candidates[0]!.externalId = "hn:99";
      throw new Error("synthetic catalog stopped after input capture");
    });
    await new AuditHnCohortUseCase(catalog).execute(scope, body);
    expect(catalog.audit).toHaveBeenCalledTimes(1);
    const captured = catalog.audit.mock.calls[0]![0];
    expect(captured.candidates[0]!.externalId).toBe("hn:42");
    expect(captured.candidates[0]).not.toBe(body.candidates[0]);
    expect(body.candidates[0]!.externalId).toBe("hn:99");
    expect(Object.isFrozen(captured)).toBe(true);
    expect(Object.isFrozen(captured.candidates)).toBe(true);
    expect(Object.isFrozen(captured.candidates[0])).toBe(true);
  });

  it("sanitizes catalog exceptions without reflecting their private message", async () => {
    const result = await new AuditHnCohortUseCase(catalogFixture()).execute(scope, input());
    expect(result).toMatchObject({ ok: false, error: { code: "external.dependency_unavailable", message: "HN cohort audit is unavailable" } });
  });

  it.each([
    ["2026-10-15T00:00:00+00:00", "2026-10-16T00:00:00+00:00", "2026-10-15T12:00:00+00:00"],
    ["2026-10-15T02:00:00+02:00", "2026-10-15T20:00:00-04:00", "2026-10-15T08:00:00-04:00"],
    ["2026-10-15T05:30:00.123+05:30", "2026-10-16T05:30:00.123+05:30", "2026-10-15T17:30:00.456+05:30"],
    ["2024-02-29T02:00:00+02:00", "2024-03-01T02:00:00+02:00", "2024-02-29T08:00:00-04:00"],
    ["2026-10-15T00:00:00Z", "2026-10-22T02:00:00+02:00", "2026-10-15T12:00:00Z"],
  ])("accepts equivalent numeric-offset instants within the inclusive seven-day bound", async (startedAt, endedAt, publishedAt) => {
    const body = input(), catalog = catalogFixture();
    body.startedAt = startedAt; body.endedAt = endedAt; body.candidates[0]!.publishedAt = publishedAt;
    await new AuditHnCohortUseCase(catalog).execute(scope, body);
    expect(catalog.audit).toHaveBeenCalledTimes(1);
    expect(catalog.audit.mock.calls[0]![0]).toMatchObject({ startedAt, endedAt, candidates: [{ publishedAt }] });
  });

  it.each([
    ["2026-02-28T00:00:00Z", "2026-03-02T00:00:00Z", "2026-02-29T12:00:00+02:00"],
    ["2026-04-30T00:00:00Z", "2026-05-02T00:00:00Z", "2026-04-31T12:00:00-04:00"],
    ["2026-10-15T00:00:00Z", "2026-10-16T00:00:00Z", "2026-10-15T24:00:00+02:00"],
    ["2026-10-15T00:00:00Z", "2026-10-16T00:00:00Z", "2026-10-15T12:60:00+02:00"],
    ["2026-10-15T00:00:00Z", "2026-10-16T00:00:00Z", "2026-10-15T12:00:00+24:00"],
    ["2026-10-15T00:00:00Z", "2026-10-16T00:00:00Z", "2026-10-15T12:00:00-00:60"],
    ["2026-10-15T00:00:00Z", "2026-10-16T00:00:00Z", "2026-10-15T12:00:00+0200"],
    ["2026-10-15T00:00:00Z", "2026-10-16T00:00:00Z", "2026-10-16T02:00:00+02:00"],
    ["2026-10-15T00:00:00Z", "2026-10-16T00:00:00Z", "2026-10-15T00:00:00+02:00"],
    ["2026-10-15T00:00:00Z", "2026-10-22T00:00:00-00:01", "2026-10-15T12:00:00Z"],
    ["2026-10-15T00:00:00Z", "2026-10-15T01:00:00+02:00", "2026-10-15T12:00:00Z"],
  ])("rejects invalid local calendar/time/offset fields and instant-window violations before catalog access", async (startedAt, endedAt, publishedAt) => {
    const body = input(), catalog = catalogFixture();
    body.startedAt = startedAt; body.endedAt = endedAt; body.candidates[0]!.publishedAt = publishedAt;
    expect(await new AuditHnCohortUseCase(catalog).execute(scope, body)).toMatchObject({ ok: false, error: { code: "validation.failed" } });
    expect(catalog.audit).not.toHaveBeenCalled();
  });

  it("canonicalizes accepted UUID identities without mutating the authorized scope or caller input", async () => {
    const authorizedScope = { tenantId: tenantId("AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA"), workspaceId: workspaceId("BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB") };
    const body = { ...input(), interestId: "CCCCCCCC-CCCC-4CCC-8CCC-CCCCCCCCCCCC", sourceBindingId: "DDDDDDDD-DDDD-4DDD-8DDD-DDDDDDDDDDDD", scanPolicyId: "EEEEEEEE-EEEE-4EEE-8EEE-EEEEEEEEEEEE" };
    const catalog = catalogFixture();
    await new AuditHnCohortUseCase(catalog).execute(authorizedScope, body);
    expect(catalog.audit).toHaveBeenCalledTimes(1);
    expect(catalog.audit.mock.calls[0]![0]).toMatchObject({ tenantId: authorizedScope.tenantId.toLowerCase(), workspaceId: authorizedScope.workspaceId.toLowerCase(),
      interestId: body.interestId.toLowerCase(), sourceBindingId: body.sourceBindingId.toLowerCase(), scanPolicyId: body.scanPolicyId.toLowerCase() });
    expect(authorizedScope.tenantId).toBe("AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA");
    expect(body.sourceBindingId).toBe("DDDDDDDD-DDDD-4DDD-8DDD-DDDDDDDDDDDD");
  });
});
