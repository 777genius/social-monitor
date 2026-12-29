import { randomUUID } from "node:crypto";
import { type INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { StaticWorkspaceAuthorizationPolicy } from "@social-monitor/identity/adapters/authorization/static-workspace-authorization-policy";
import { VerifyApiKeyUseCase } from "@social-monitor/identity/features/verify-api-key/verify-api-key.use-case";
import { UserWorkspaceRequestAuthorizer } from "@social-monitor/identity/interfaces/authorization/user-workspace-request.authorizer";
import { WorkspaceRoleHeaderParser } from "@social-monitor/identity/interfaces/authorization/workspace-role-header.parser";
import { ApiKeyRequestAuthorizer } from "@social-monitor/identity/interfaces/rest/api-key-request-authorizer";
import { IDENTITY_PUBLIC_API_AUDIT_WRITER, IDENTITY_PUBLIC_API_RATE_LIMITER,
  IDENTITY_PUBLIC_API_RATE_LIMIT_PER_MINUTE } from "@social-monitor/identity/interfaces/rest/identity-provider-tokens";
import { USER_ACCESS_TOKEN_VERIFIER, USER_WORKSPACE_MEMBERSHIP_VERIFIER, WORKSPACE_AUTHORIZATION_POLICY } from "@social-monitor/identity/ports";
import { READER_VALUE_SCORING_PROVIDER } from "@social-monitor/relevance/interfaces/rest/reader-value-scoring-provider-tokens";
import { DomainError, err, ok, userId } from "@social-monitor/shared-kernel";
import request from "supertest";

import { DomainErrorFilter } from "../../../../apps/api-gateway/src/domain-error.filter";
import { readerPostAuditFixture } from "../../../../test/support/reader-post-assessment-audit";
import { AuditReaderPostAssessmentsUseCase } from "../../features/audit-reader-post-assessments/audit-reader-post-assessments.use-case";
import { readerPostsProviders } from "./reader-posts.providers";
import { ReaderPostsController } from "./reader-posts.controller";
import { SUMMARY_PRISMA_CLIENT } from "./summary-provider-tokens";

/** Real controller/provider/use-case/current-input/SQL composition; token and
 * membership verification are synthetic. No production authority is claimed. */
describe("normal assessment aggregate audit HTTP boundary", () => {
  let f: Awaited<ReturnType<typeof readerPostAuditFixture>>;
  let app: INestApplication;
  let membership: jest.Mock;
  let verify: jest.Mock;
  let rateLimit: jest.Mock;
  let audit: jest.Mock;
  let auditExecute: jest.SpiedFunction<AuditReaderPostAssessmentsUseCase["execute"]>;
  const actor = userId(randomUUID());
  const legacyAuthorize = jest.fn().mockResolvedValue({});
  beforeAll(async () => {
    f = await readerPostAuditFixture();
    const post = await f.insertPost();
    await f.insertAssessment(post.input);
    verify = jest.fn(); membership = jest.fn();
    rateLimit = jest.fn(); audit = jest.fn();
    const module = await Test.createTestingModule({ controllers: [ReaderPostsController], providers: [
      UserWorkspaceRequestAuthorizer,
      { provide: USER_ACCESS_TOKEN_VERIFIER, useValue: { verify } },
      { provide: USER_WORKSPACE_MEMBERSHIP_VERIFIER, useValue: { verify: membership } },
      { provide: WORKSPACE_AUTHORIZATION_POLICY, useValue: new StaticWorkspaceAuthorizationPolicy() },
      { provide: WorkspaceRoleHeaderParser, useValue: { parse: () => ["owner"] } },
      ApiKeyRequestAuthorizer,
      { provide: VerifyApiKeyUseCase, useValue: { execute: jest.fn() } },
      { provide: IDENTITY_PUBLIC_API_RATE_LIMITER, useValue: { check: rateLimit } },
      { provide: IDENTITY_PUBLIC_API_AUDIT_WRITER, useValue: { record: audit } },
      { provide: IDENTITY_PUBLIC_API_RATE_LIMIT_PER_MINUTE, useValue: 60 },
      { provide: SUMMARY_PRISMA_CLIENT, useValue: f.client },
      { provide: READER_VALUE_SCORING_PROVIDER, useValue: "openrouter-systemone" },
      ...readerPostsProviders,
    ] }).compile();
    jest.spyOn(module.get(ApiKeyRequestAuthorizer), "authorize").mockImplementation(legacyAuthorize);
    auditExecute = jest.spyOn(module.get(AuditReaderPostAssessmentsUseCase), "execute");
    app = module.createNestApplication(); app.useGlobalFilters(new DomainErrorFilter()); await app.init();
  });
  beforeEach(() => {
    verify.mockReset().mockResolvedValue({ tenantId: f.window.tenantId, workspaceId: f.window.workspaceId,
      subject: actor, roles: ["viewer"], issuer: "synthetic", audience: ["synthetic"] });
    membership.mockReset().mockResolvedValue({ tenantId: f.window.tenantId, workspaceId: f.window.workspaceId,
      userId: actor, roles: ["viewer"], source: "durable" });
    legacyAuthorize.mockClear();
    auditExecute.mockClear();
    rateLimit.mockReset().mockResolvedValue(ok({ allowed: true, limit: 60, remaining: 59,
      resetAt: "2026-12-05T12:01:00.000Z" }));
    audit.mockReset().mockResolvedValue(ok({ auditEventId: randomUUID(), occurredAt: "2026-12-05T12:00:00.000Z" }));
  });
  afterAll(async () => { await app?.close(); await f?.db.close(); });
  const query = () => ({ interestId: f.window.interestId, startedAt: f.window.startedAt.toISOString(), endedAt: f.window.endedAt.toISOString() });
  const get = (params: object = query(), token: string | null = "token-value", workspace = f.window.workspaceId) => {
    const call = request(app.getHttpServer()).get("/reader-posts/assessment-audit").query(params)
      .set("x-tenant-id", f.window.tenantId).set("x-workspace-id", workspace).set("x-workspace-role", "owner");
    return token === null ? call : call.set("authorization", `Bearer ${token}`);
  };

  it("returns a no-store aggregate through normal durable user authorization and production DI", async () => {
    const response = await get().expect(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(Object.keys(response.body).sort()).toEqual(["configuration", "endedAt", "interestId", "observedAt", "providers", "startedAt", "total"]);
    expect(response.body.total).toMatchObject({ denominator: 1, reasons: { valid: 1 } });
    expect(response.body.providers[0]).toMatchObject({ providerKey: "x-twitter", denominator: 1 });
    expect(legacyAuthorize).not.toHaveBeenCalled();
    expect(rateLimit).toHaveBeenCalledTimes(1);
    expect(rateLimit).toHaveBeenCalledWith({ subjectKey: `user:${actor}`, operation: "feed.read", limit: 60, windowSeconds: 60 });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ actorType: "user", actorId: actor, action: "feed.read",
      outcome: "succeeded", metadata: expect.objectContaining({ requiredScope: "read:feed", membershipSource: "durable" }) }));
    expect(membership).toHaveBeenCalledWith(expect.objectContaining({ userId: actor, tenantId: f.window.tenantId, workspaceId: f.window.workspaceId }));
  });

  it("applies the existing per-user rate limit and records denial before the audit use case or SQL", async () => {
    rateLimit.mockResolvedValue(err(new DomainError("operation.rate_limited", "Public API rate limit exceeded")));
    const before = f.statements.length;
    await get().expect(429);
    expect(rateLimit).toHaveBeenCalledTimes(1);
    expect(rateLimit).toHaveBeenCalledWith({ subjectKey: `user:${actor}`, operation: "feed.read", limit: 60, windowSeconds: 60 });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ actorType: "user", actorId: actor, action: "feed.read",
      outcome: "denied", reasonCode: "operation.rate_limited" }));
    expect(auditExecute).not.toHaveBeenCalled();
    expect(f.statements).toHaveLength(before);
    expect(legacyAuthorize).not.toHaveBeenCalled();
  });

  it.each(["missing-bearer", "api-key", "token-claim-membership", "missing-membership", "wrong-workspace", "wrong-tenant", "no-reader-role"])(
    "refuses %s before audit SQL without a header/API-key fallback", async condition => {
      if (condition === "token-claim-membership") membership.mockResolvedValue({ source: "token_claim", roles: ["viewer"] });
      if (condition === "missing-membership") membership.mockResolvedValue(null);
      if (condition === "no-reader-role") membership.mockResolvedValue({ source: "durable", roles: [] });
      if (condition === "wrong-tenant") verify.mockResolvedValue({ tenantId: randomUUID(), workspaceId: f.window.workspaceId, subject: actor, roles: ["viewer"] });
      const before = f.statements.length;
      await get(query(), condition === "missing-bearer" ? null : condition === "api-key" ? "smk_test-secret" : "token-value",
        condition === "wrong-workspace" ? randomUUID() as typeof f.window.workspaceId : undefined).expect(403);
      expect(f.statements).toHaveLength(before);
      expect(legacyAuthorize).not.toHaveBeenCalled();
      expect(rateLimit).not.toHaveBeenCalled();
      expect(auditExecute).not.toHaveBeenCalled();
    },
  );

  it.each(["missing-interest", "invalid-interest", "invalid-start", "reverse-window", "oversized-window"])(
    "rejects %s before reading source data", async condition => {
      const params: Record<string, unknown> = query();
      if (condition === "missing-interest") delete params.interestId;
      if (condition === "invalid-interest") params.interestId = "invalid";
      if (condition === "invalid-start") params.startedAt = "invalid";
      if (condition === "reverse-window") params.endedAt = params.startedAt;
      if (condition === "oversized-window") params.endedAt = "2027-01-01T00:00:00Z";
      const before = f.statements.length;
      await get(params).expect(400);
      expect(f.statements).toHaveLength(before);
    },
  );

  it("preserves existing browse authorization and response behavior", async () => {
    const response = await request(app.getHttpServer()).get("/reader-posts").query({ ...query(), order: "likes", limit: 1 })
      .set("x-tenant-id", f.window.tenantId).set("x-workspace-id", f.window.workspaceId)
      .set("authorization", "Bearer smk_test-secret").expect(200);
    expect(response.body).toMatchObject({ total: 1, items: [{ usefulness: "useful", relevance: "central" }] });
    expect(response.body).not.toHaveProperty("configuration");
    expect(legacyAuthorize).toHaveBeenCalledWith(expect.objectContaining({ requiredScope: "read:feed", operation: "feed.read" }));
  });

  it("declines an audit when the normal runtime has no durable catalog", async () => {
    const module = await Test.createTestingModule({ providers: [
      { provide: SUMMARY_PRISMA_CLIENT, useValue: null },
      { provide: READER_VALUE_SCORING_PROVIDER, useValue: "openrouter-systemone" }, ...readerPostsProviders,
    ] }).compile();
    try {
      expect(await module.get(AuditReaderPostAssessmentsUseCase).execute(f.window))
        .toMatchObject({ ok: false, error: { code: "external.dependency_unavailable" } });
    } finally { await module.close(); }
  });
});
