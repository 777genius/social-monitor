import { ValidationPipe, type INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { UserWorkspaceRequestAuthorizer } from "@social-monitor/identity/interfaces/authorization/user-workspace-request.authorizer";
import request from "supertest";

import { PreviewPreliminarySummaryUseCase } from "../../features/preview-preliminary-summary/preview-preliminary-summary.use-case";
import { PreliminarySummaryPreviewController } from "./preliminary-summary-preview.controller";

const ids = Array.from({ length: 7 }, (_, i) => `00000000-0000-7000-8000-${String(i + 1).padStart(12, "0")}`);
const [tenant, workspace, interest, actor, feed, source, binding] = ids as [string, string, string, string, string, string, string];
const body = () => ({ interestId: interest, localDay: "2026-11-26", timezone: "Europe/Kyiv",
  periodStartedAt: "2026-11-25T22:00:00.000Z", periodEndedAt: "2026-11-26T22:00:00.000Z",
  reviewedAt: "2026-12-03T12:00:00.000Z", coverageDisclosure: "Some sources unavailable.",
  title: "Synthetic review", claims: [{ text: "A synthetic claim.", supportingLinks: [], citations: [{
    feedItemId: feed, sourceItemId: source, sourceBindingId: binding,
    sourceRevisionSha256: "a".repeat(64), url: "https://example.com/article",
  }] }] });

describe("preliminary preview HTTP boundary", () => {
  let app: INestApplication;
  let auth: { authorize: jest.Mock };
  let access: { check: jest.Mock };

  beforeEach(async () => {
    auth = { authorize: jest.fn().mockResolvedValue({ actorId: actor, membershipSource: "durable" }) };
    access = { check: jest.fn().mockResolvedValue("allowed") };
    const preview = new PreviewPreliminarySummaryUseCase(access, { read: async () => ({
      status: "available", observations: [{ tenantId: tenant, workspaceId: workspace, interestId: interest,
        feedItemId: feed, sourceItemId: source, sourceBindingId: binding, sourceTenantId: tenant,
        sourceWorkspaceId: workspace, sourceItemBindingId: binding, sourceRevisionSha256: "a".repeat(64),
        canonicalUrl: "https://example.com/article", visibility: "visible",
        feedPublishedAt: "2026-11-26T00:00:00.000000Z" }],
    }) });
    const module = await Test.createTestingModule({ controllers: [PreliminarySummaryPreviewController],
      providers: [{ provide: UserWorkspaceRequestAuthorizer, useValue: auth },
        { provide: PreviewPreliminarySummaryUseCase, useValue: preview }] }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
  });

  afterEach(async () => { await app.close(); });

  it("returns the authenticated scoped preliminary preview without caching", async () => {
    const response = await request(app.getHttpServer()).post("/preliminary-summary-previews")
      .set("x-tenant-id", tenant).set("x-workspace-id", workspace).set("authorization", "Bearer token-value")
      .send(body()).expect(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body).toMatchObject({ kind: "preliminary_preview", edition: {
      tenantId: tenant, workspaceId: workspace, reviewerId: actor,
      provenance: "editorially_prepared_preliminary", coverage: "incomplete", assessment: "not_jev_assessed",
    } });
    expect(response.body.digest).toMatch(/^[a-f0-9]{64}$/u);
    expect(auth.authorize).toHaveBeenCalledWith(expect.objectContaining({ operation: "reader-summaries.read" }));
    expect(access.check).toHaveBeenCalledTimes(2);
  });

  it("rejects attempts to supply trusted scope or provenance fields", async () => {
    await request(app.getHttpServer()).post("/preliminary-summary-previews")
      .set("x-tenant-id", tenant).set("x-workspace-id", workspace).set("authorization", "Bearer token-value")
      .send({ ...body(), reviewerId: "forged", provenance: "generated" }).expect(400);
    expect(auth.authorize).not.toHaveBeenCalled();
  });

  it("does not preview when the authenticated principal has only token-claim membership", async () => {
    auth.authorize.mockResolvedValue({ actorId: actor, membershipSource: "token_claim" });
    const controller = app.get(PreliminarySummaryPreviewController);
    await expect(controller.create(tenant, workspace, "Bearer token-value", body())).rejects.toMatchObject({
      code: "authorization.denied",
    });
    expect(access.check).not.toHaveBeenCalled();
  });
});
