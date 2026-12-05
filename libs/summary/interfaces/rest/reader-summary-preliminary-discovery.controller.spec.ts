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
import { DomainError, err, ok, tenantId, workspaceId, userId } from "@social-monitor/shared-kernel";
import request from "supertest";

import { DomainErrorFilter } from "../../../../apps/api-gateway/src/domain-error.filter";
import { DiscoverPreliminaryPublicationsUseCase } from "../../features/discover-preliminary-publications/discover-preliminary-publications.use-case";
import { discoveryFixture, discoveryTestId } from "../../features/discover-preliminary-publications/discover-preliminary-publications.spec-support";
import { GetReaderSummaryUseCase } from "../../features/get-reader-summary/get-reader-summary.use-case";
import { ListReaderSummariesUseCase } from "../../features/list-reader-summaries/list-reader-summaries.use-case";
import { ListReaderSummaryPeriodsUseCase } from "../../features/list-reader-summary-periods/list-reader-summary-periods.use-case";
import { ReadPreliminaryPublicationDayUseCase } from "../../features/read-preliminary-publication/read-preliminary-publication-day.use-case";
import { ReaderSummaryController } from "./reader-summary.controller";

describe("reader-summary optional preliminary discovery HTTP boundary", () => {
  let app: INestApplication;
  let candidates: jest.Mock;
  let verifyToken: jest.Mock;
  let membership: jest.Mock;
  let list: jest.Mock;
  let legacyAuth: jest.Mock;
  let rateLimit: jest.Mock;
  let audit: jest.Mock;
  const f = discoveryFixture();
  const member = () => ({ tenantId: tenantId(f.scope.tenantId), workspaceId: workspaceId(f.scope.workspaceId),
    userId: userId(f.actorId), roles: ["viewer"], source: "durable" });
  const query = { preliminaryLocalDay: f.input.localDay, timezone: f.input.timezone, scopeType: "workspace", limit: 1 };
  const get = (params: object, token: string | null = "token-value", targetWorkspace = f.scope.workspaceId) => {
    const call = request(app.getHttpServer()).get("/reader-summaries").query(params)
      .set("x-tenant-id", f.scope.tenantId).set("x-workspace-id", targetWorkspace).set("x-workspace-role", "owner");
    return token === null ? call : call.set("authorization", `Bearer ${token}`);
  };
  beforeEach(async () => {
    candidates = jest.fn().mockResolvedValue({ status: "available", interestIds: [f.interestId] });
    verifyToken = jest.fn().mockResolvedValue({ tenantId: tenantId(f.scope.tenantId), workspaceId: workspaceId(f.scope.workspaceId),
      subject: userId(f.actorId), roles: ["viewer"], issuer: "synthetic", audience: ["synthetic"] });
    membership = jest.fn().mockResolvedValue(member());
    list = jest.fn().mockResolvedValue(ok({ items: [], nextCursor: "normal-cursor" }));
    legacyAuth = jest.fn().mockResolvedValue({});
    rateLimit = jest.fn().mockResolvedValue(ok({ allowed: true, limit: 60, remaining: 59,
      resetAt: "2026-12-05T12:01:00.000Z" }));
    audit = jest.fn().mockResolvedValue(ok({ auditEventId: discoveryTestId(99), occurredAt: "2026-12-05T12:00:00.000Z" }));
    const module = await Test.createTestingModule({ controllers: [ReaderSummaryController], providers: [
      UserWorkspaceRequestAuthorizer,
      { provide: USER_ACCESS_TOKEN_VERIFIER, useValue: { verify: verifyToken } },
      { provide: USER_WORKSPACE_MEMBERSHIP_VERIFIER, useValue: { verify: membership } },
      { provide: WORKSPACE_AUTHORIZATION_POLICY, useValue: new StaticWorkspaceAuthorizationPolicy() },
      ApiKeyRequestAuthorizer,
      { provide: VerifyApiKeyUseCase, useValue: { execute: jest.fn() } },
      { provide: IDENTITY_PUBLIC_API_RATE_LIMITER, useValue: { check: rateLimit } },
      { provide: IDENTITY_PUBLIC_API_AUDIT_WRITER, useValue: { record: audit } },
      { provide: IDENTITY_PUBLIC_API_RATE_LIMIT_PER_MINUTE, useValue: 60 },
      { provide: WorkspaceRoleHeaderParser, useValue: { parse: () => ["owner"] } },
      { provide: ListReaderSummariesUseCase, useValue: { execute: list } },
      { provide: ListReaderSummaryPeriodsUseCase, useValue: {} }, { provide: GetReaderSummaryUseCase, useValue: {} },
      { provide: DiscoverPreliminaryPublicationsUseCase, useValue: new DiscoverPreliminaryPublicationsUseCase({ read: candidates },
        new ReadPreliminaryPublicationDayUseCase({ check: async () => "allowed" }, { readDay: async () => f.available })) },
    ] }).compile();
    jest.spyOn(module.get(ApiKeyRequestAuthorizer), "authorize").mockImplementation(legacyAuth);
    app = module.createNestApplication();
    app.useGlobalFilters(new DomainErrorFilter());
    await app.init();
  });
  afterEach(async () => { await app.close(); });

  it("adds minimal no-store addresses through durable user auth while preserving the AI page", async () => {
    const response = await get(query).expect(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body).toEqual({ items: [], nextCursor: "normal-cursor", preliminaryPublications: [{
      interestId: f.interestId, publicationId: f.publicationId, localDay: f.input.localDay, timezone: f.input.timezone,
      digest: f.edition.digest,
    }] });
    expect(legacyAuth).not.toHaveBeenCalled();
    expect(rateLimit).toHaveBeenCalledTimes(1);
    expect(rateLimit).toHaveBeenCalledWith({ subjectKey: `user:${f.actorId}`,
      operation: "reader-summaries.read", limit: 60, windowSeconds: 60 });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ actorType: "user", actorId: f.actorId,
      action: "reader-summaries.read", outcome: "succeeded" }));
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ scope: { type: "workspace" }, limit: 1 }));
  });

  it("applies the existing per-user rate limit before discovery or summary queries", async () => {
    rateLimit.mockResolvedValue(err(new DomainError("operation.rate_limited", "Public API rate limit exceeded")));
    await get(query).expect(429);
    expect(rateLimit).toHaveBeenCalledTimes(1);
    expect(rateLimit).toHaveBeenCalledWith({ subjectKey: `user:${f.actorId}`,
      operation: "reader-summaries.read", limit: 60, windowSeconds: 60 });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ actorType: "user", actorId: f.actorId,
      action: "reader-summaries.read", outcome: "denied", reasonCode: "operation.rate_limited" }));
    expect(candidates).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(legacyAuth).not.toHaveBeenCalled();
  });

  it("omits metadata and keeps existing API-key authorization when the query is absent", async () => {
    const response = await get({ limit: 1 }, "smk_test-secret").expect(200);
    expect(response.body).toEqual({ items: [], nextCursor: "normal-cursor" });
    expect(legacyAuth).toHaveBeenCalled();
    expect(verifyToken).not.toHaveBeenCalled();
    expect(candidates).not.toHaveBeenCalled();
  });

  it.each(["api-key", "missing-token", "token-claim-only", "no-membership", "wrong-workspace"])(
    "rejects %s without inventory access or a legacy auth fallback", async (condition) => {
      if (condition === "token-claim-only") membership.mockResolvedValue({ ...member(), source: "token_claim" });
      if (condition === "no-membership") membership.mockResolvedValue(null);
      const token = condition === "api-key" ? "smk_test-secret" : condition === "missing-token" ? null : "token-value";
      const response = await get(query, token, condition === "wrong-workspace" ? discoveryTestId(90) : undefined);
      expect(response.status).toBe(403);
      expect(candidates).not.toHaveBeenCalled();
      expect(list).not.toHaveBeenCalled();
      expect(legacyAuth).not.toHaveBeenCalled();
    },
  );

  it.each([{ ...query, timezone: undefined }, { ...query, preliminaryLocalDay: "2026-02-30" },
    { ...query, timezone: "Not/AZone" }, { ...query, scopeType: "interest", interestId: f.interestId },
    { ...query, interestId: f.interestId }])("rejects an invalid scoped day query %o", async (params) => {
      await get(params).expect(400);
      expect(candidates).not.toHaveBeenCalled();
      expect(list).not.toHaveBeenCalled();
    });
});
