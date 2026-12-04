import { ValidationPipe, type INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { UserWorkspaceRequestAuthorizer } from "@social-monitor/identity/interfaces/authorization/user-workspace-request.authorizer";
import request from "supertest";

import { sealPreliminarySummaryEdition } from "../../domain/value-objects/preliminary-summary-edition";
import { PublishPreliminarySummaryUseCase } from "../../features/publish-preliminary-summary/publish-preliminary-summary.use-case";
import { ReconcilePreliminaryPublicationUseCase } from "../../features/publish-preliminary-summary/reconcile-preliminary-publication.use-case";
import { PreliminaryPublicationWriteController } from "./preliminary-publication-write.controller";
import { preliminarySummaryEditionRequest } from "./preliminary-summary-edition.request-mapper";

const id = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const body = () => ({ interestId: id(3), localDay: "2026-11-26", timezone: "Europe/Kyiv",
  periodStartedAt: "2026-11-25T22:00:00.000Z", periodEndedAt: "2026-11-26T22:00:00.000Z",
  reviewedAt: "2026-12-03T12:00:00.000Z", coverageDisclosure: "Synthetic incomplete coverage.", title: "Synthetic",
  claims: [{ text: "Synthetic claim.", supportingLinks: [], citations: [{ feedItemId: id(5), sourceItemId: id(6),
    sourceBindingId: id(7), sourceRevisionSha256: "a".repeat(64), url: "https://example.com/article" }] }] });
const requestBody = () => {
  const value = body();
  const previewDigest = sealPreliminarySummaryEdition(preliminarySummaryEditionRequest({
    tenantId: id(1), workspaceId: id(2), reviewerId: id(4), body: value,
  })).digest;
  return { ...value, previewDigest };
};

describe("candidate preliminary publication write HTTP boundary", () => {
  let app: INestApplication;
  let authorize: jest.Mock;
  let access: { check: jest.Mock };
  let store: { publish: jest.Mock; reconcile: jest.Mock };
  beforeEach(async () => {
    authorize = jest.fn().mockResolvedValue({ actorId: id(4), membershipSource: "durable" });
    access = { check: jest.fn().mockResolvedValue("allowed") };
    store = { publish: jest.fn().mockResolvedValue({ status: "unknown" }), reconcile: jest.fn().mockResolvedValue({
      status: "committed", receipt: { publicationId: id(9), editionDigest: requestBody().previewDigest,
        provenance: "editorially_prepared_preliminary" },
    }) };
    const module = await Test.createTestingModule({ controllers: [PreliminaryPublicationWriteController], providers: [
      { provide: UserWorkspaceRequestAuthorizer, useValue: { authorize } },
      { provide: PublishPreliminarySummaryUseCase, useValue: new PublishPreliminarySummaryUseCase(access, store) },
      { provide: ReconcilePreliminaryPublicationUseCase, useValue: new ReconcilePreliminaryPublicationUseCase(access, store) },
    ] }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
  });
  afterEach(async () => { await app.close(); });

  it("reports an uncertain commit and reconciles the same key without retrying publication", async () => {
    const first = await request(app.getHttpServer()).post("/preliminary-publication-requests")
      .set("x-tenant-id", id(1)).set("x-workspace-id", id(2)).set("authorization", "Bearer token-value")
      .set("idempotency-key", "day-26").send(requestBody()).expect(200);
    expect(first.headers["cache-control"]).toBe("no-store");
    expect(first.body).toEqual({ status: "unknown" });
    const resolved = await request(app.getHttpServer()).post("/preliminary-publication-requests/reconcile")
      .set("x-tenant-id", id(1)).set("x-workspace-id", id(2)).set("authorization", "Bearer token-value")
      .set("idempotency-key", "day-26").send(requestBody()).expect(200);
    expect(resolved.body).toMatchObject({ status: "committed", receipt: { publicationId: id(9),
      editionDigest: requestBody().previewDigest, provenance: "editorially_prepared_preliminary" } });
    expect(store.publish).toHaveBeenCalledTimes(1);
    expect(store.reconcile).toHaveBeenCalledWith(expect.objectContaining({ actorId: id(4), idempotencyKey: "day-26",
      scope: { tenantId: id(1), workspaceId: id(2), interestId: id(3) } }));
  });

  it("rejects forged scope or provenance before invoking publication", async () => {
    await request(app.getHttpServer()).post("/preliminary-publication-requests")
      .set("x-tenant-id", id(1)).set("x-workspace-id", id(2)).set("authorization", "Bearer token-value")
      .set("idempotency-key", "day-26").send({ ...requestBody(), reviewerId: id(10), provenance: "generated" }).expect(400);
    expect(authorize).not.toHaveBeenCalled();
    expect(store.publish).not.toHaveBeenCalled();
  });

  it("does not turn read authorization into publication permission", async () => {
    access.check.mockResolvedValue("denied");
    const controller = app.get(PreliminaryPublicationWriteController);
    await expect(controller.create(id(1), id(2), "Bearer token-value", "day-26", requestBody()))
      .rejects.toMatchObject({ code: "authorization.denied" });
    expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ operation: "preliminary_publications.publish" }));
    expect(store.publish).not.toHaveBeenCalled();
  });

  it("rejects token-only membership before checking publication access", async () => {
    authorize.mockResolvedValue({ actorId: id(4), membershipSource: "token_claim" });
    const controller = app.get(PreliminaryPublicationWriteController);
    await expect(controller.create(id(1), id(2), "Bearer token-value", "day-26", requestBody()))
      .rejects.toMatchObject({ code: "authorization.denied" });
    expect(access.check).not.toHaveBeenCalled();
  });
});
