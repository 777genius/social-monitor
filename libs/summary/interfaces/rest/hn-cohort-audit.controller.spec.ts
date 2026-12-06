import { randomUUID } from "node:crypto";
import { type INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import { StaticWorkspaceAuthorizationPolicy } from "@social-monitor/identity/adapters/authorization/static-workspace-authorization-policy";
import { VerifyApiKeyUseCase } from "@social-monitor/identity/features/verify-api-key/verify-api-key.use-case";
import { UserWorkspaceRequestAuthorizer } from "@social-monitor/identity/interfaces/authorization/user-workspace-request.authorizer";
import { ApiKeyRequestAuthorizer } from "@social-monitor/identity/interfaces/rest/api-key-request-authorizer";
import { IDENTITY_PUBLIC_API_AUDIT_WRITER, IDENTITY_PUBLIC_API_RATE_LIMITER, IDENTITY_PUBLIC_API_RATE_LIMIT_PER_MINUTE } from "@social-monitor/identity/interfaces/rest/identity-provider-tokens";
import { USER_ACCESS_TOKEN_VERIFIER, USER_WORKSPACE_MEMBERSHIP_VERIFIER, WORKSPACE_AUTHORIZATION_POLICY } from "@social-monitor/identity/ports";
import { DomainError, err, ok, userId } from "@social-monitor/shared-kernel";
import request from "supertest";
import { DomainErrorFilter } from "../../../../apps/api-gateway/src/domain-error.filter";
import { hnCohortAuditFixture } from "../../../../test/support/hn-cohort-audit";
import { HnCohortAuditController } from "./hn-cohort-audit.controller";
import { hnCohortAuditProviders } from "./hn-cohort-audit.providers";
import { SUMMARY_PRISMA_CLIENT } from "./summary-provider-tokens";

describe("private HN cohort HTTP durable user and read limiter boundary", () => {
  let f: Awaited<ReturnType<typeof hnCohortAuditFixture>>, app: INestApplication;
  const actor = userId(randomUUID()), verify = jest.fn(), membership = jest.fn(), rateLimit = jest.fn(), audit = jest.fn(), apiKey = jest.fn();
  beforeAll(async () => {
    f = await hnCohortAuditFixture();
    const source = await f.insertSource(); await f.insertFeed(source);
    const module = await Test.createTestingModule({ controllers: [HnCohortAuditController], providers: [
      UserWorkspaceRequestAuthorizer, ApiKeyRequestAuthorizer,
      { provide: USER_ACCESS_TOKEN_VERIFIER, useValue: { verify } },
      { provide: USER_WORKSPACE_MEMBERSHIP_VERIFIER, useValue: { verify: membership } },
      { provide: WORKSPACE_AUTHORIZATION_POLICY, useValue: new StaticWorkspaceAuthorizationPolicy() },
      { provide: VerifyApiKeyUseCase, useValue: { execute: apiKey } },
      { provide: IDENTITY_PUBLIC_API_RATE_LIMITER, useValue: { check: rateLimit } },
      { provide: IDENTITY_PUBLIC_API_AUDIT_WRITER, useValue: { record: audit } },
      { provide: IDENTITY_PUBLIC_API_RATE_LIMIT_PER_MINUTE, useValue: 60 },
      { provide: SUMMARY_PRISMA_CLIENT, useValue: f.client }, ...hnCohortAuditProviders,
    ] }).compile();
    app = module.createNestApplication(); app.useGlobalFilters(new DomainErrorFilter()); await app.init();
  });
  afterAll(async () => { await app?.close(); await f?.db.close(); });
  beforeEach(() => {
    verify.mockReset().mockResolvedValue({ tenantId: f.query.tenantId, workspaceId: f.query.workspaceId,
      subject: actor, roles: ["viewer"], issuer: "synthetic", audience: ["synthetic"] });
    membership.mockReset().mockResolvedValue({ tenantId: f.query.tenantId, workspaceId: f.query.workspaceId,
      userId: actor, roles: ["viewer"], source: "durable" });
    rateLimit.mockReset().mockResolvedValue(ok({ allowed: true, limit: 60, remaining: 59, resetAt: "2026-10-16T00:01:00Z" }));
    audit.mockReset().mockResolvedValue(ok({ auditEventId: randomUUID(), occurredAt: "2026-10-16T00:00:00Z" }));
    apiKey.mockClear();
  });
  const body = () => ({ interestId: f.query.interestId, sourceBindingId: f.query.sourceBindingId,
    scanPolicyId: f.query.scanPolicyId, startedAt: f.query.startedAt, endedAt: f.query.endedAt,
    expectedBindingConfigSha256: f.query.expectedBindingConfigSha256, candidates: f.query.candidates });
  const post = (token: string | null = "synthetic-token", path = "/reader-posts/hn-cohort-audit") => {
    const call = request(app.getHttpServer()).post(path)
      .set("x-tenant-id", f.query.tenantId).set("x-workspace-id", f.query.workspaceId).set("x-workspace-role", "owner");
    return token === null ? call : call.set("authorization", `Bearer ${token}`);
  };

  it("returns no-store aggregate evidence with metadata-only audit and no private body reflection", async () => {
    const response = await post().send(body()).expect(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body.partition.source_present_visible_row_status).toBe(1);
    expect(response.body.coverage.recoveryAuthorized).toBe(false);
    const serialized = JSON.stringify({ response: response.body, audit: audit.mock.calls });
    for (const privateValue of ["hn:42", "https://example.test/story", "Synthetic"]) expect(serialized).not.toContain(privateValue);
    expect(apiKey).not.toHaveBeenCalled();
    expect(rateLimit).toHaveBeenCalledWith({ subjectKey: `user:${actor}`, operation: "feed.read", limit: 60, windowSeconds: 60 });
  });

  it("documents transport-owned Content-Length without exposing a client header argument", () => {
    const document = SwaggerModule.createDocument(app, new DocumentBuilder().build());
    const operation = document.paths["/reader-posts/hn-cohort-audit"]!.post!;
    const headers = operation.parameters?.flatMap(parameter => "in" in parameter && parameter.in === "header" ? [parameter.name.toLowerCase()] : []);
    expect(headers).toEqual(expect.arrayContaining(["x-tenant-id", "x-workspace-id"]));
    expect(headers).not.toContain("content-length");
    expect(operation.description).toContain("Content-Length");
  });

  it("observes the same binding and visible link for uppercase UUID inputs and numeric-offset timestamps", async () => {
    const response = await post().send({ ...body(), interestId: f.query.interestId.toUpperCase(),
      sourceBindingId: f.query.sourceBindingId.toUpperCase(), scanPolicyId: f.query.scanPolicyId.toUpperCase(),
      startedAt: "2026-10-15T02:00:00+02:00", endedAt: "2026-10-15T20:00:00-04:00",
      candidates: [{ ...body().candidates[0], publishedAt: "2026-10-15T08:00:00-04:00" }],
    }).expect(200);
    expect(response.body.sourceBindingId).toBe(f.query.sourceBindingId);
    expect(response.body.partition).toMatchObject({ source_present_visible_row_status: 1, source_present_other_binding_or_key_conflict: 0, unknown: 0 });
    expect(response.body.overlaps).toMatchObject({ sourceOtherBinding: 0, otherBindingKey: 0, sourceOutsideWindow: 0 });
    expect(rateLimit).toHaveBeenCalledTimes(1);
  });

  it.each(["missing-bearer", "api-key", "token-claim", "missing-membership", "wrong-workspace", "no-reader-role"])("refuses %s before SQL without role/header fallback", async kind => {
    if (kind === "token-claim") membership.mockResolvedValue({ source: "token_claim", roles: ["viewer"] });
    if (kind === "missing-membership") membership.mockResolvedValue(null);
    if (kind === "wrong-workspace") verify.mockResolvedValue({ tenantId: f.query.tenantId, workspaceId: randomUUID(), subject: actor, roles: ["viewer"] });
    if (kind === "no-reader-role") membership.mockResolvedValue({ source: "durable", roles: [] });
    const before = f.statements.length;
    await post(kind === "missing-bearer" ? null : kind === "api-key" ? "smk_test-secret" : undefined).send(body()).expect(403);
    expect(f.statements).toHaveLength(before); expect(rateLimit).not.toHaveBeenCalled(); expect(apiKey).not.toHaveBeenCalled();
    if (kind === "api-key") {
      expect(verify).not.toHaveBeenCalled(); expect(membership).not.toHaveBeenCalled();
    }
  });

  it("rate limits before cohort SQL", async () => {
    rateLimit.mockResolvedValue(err(new DomainError("operation.rate_limited", "Public API rate limit exceeded")));
    const before = f.statements.length;
    await post().send(body()).expect(429);
    expect(f.statements).toHaveLength(before);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: "denied", reasonCode: "operation.rate_limited" }));
  });

  it("rejects oversized raw whitespace even when decoded JSON is small", async () => {
    const before = f.statements.length;
    const response = await post().set("content-type", "application/json").send(JSON.stringify(body()) + " ".repeat(65536)).expect(400);
    expect(f.statements).toHaveLength(before);
    expect(JSON.stringify(response.body)).not.toContain("hn:42");
  });

  it("refuses chunked JSON instead of claiming an unmeasured raw bound", async () => {
    const before = f.statements.length;
    const call = post().set("transfer-encoding", "chunked").set("content-type", "application/json");
    call.write(JSON.stringify(body()));
    await call.expect(400);
    expect(f.statements).toHaveLength(before);
    expect(rateLimit).toHaveBeenCalledTimes(1);
  });

  it("refuses invalid cohort input with a generic private-safe error before SQL", async () => {
    const before = f.statements.length;
    const response = await post().send({ ...body(), candidates: [{ ...body().candidates[0], externalId: "hn:0" }] }).expect(400);
    expect(f.statements).toHaveLength(before); expect(JSON.stringify(response.body)).not.toContain("hn:0");
  });

  it.each(["/reader-posts/hn-cohort-audit", "/READER-POSTS/HN-COHORT-AUDIT/"])("does not reflect malformed private JSON at %s from the normal body parser", async path => {
    const before = f.statements.length;
    const response = await post(undefined, path).set("content-type", "application/json").send('hn:42-private-synthetic').expect(400);
    expect(f.statements).toHaveLength(before);
    expect(JSON.stringify(response.body)).not.toContain("hn:42");
    expect(response.headers["cache-control"]).toBe("no-store");
  });
});
