import { type INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { UserWorkspaceRequestAuthorizer } from "@social-monitor/identity/interfaces/authorization/user-workspace-request.authorizer";
import { ok } from "@social-monitor/shared-kernel";
import request from "supertest";

import { sealPreliminarySummaryEdition } from "../../domain/value-objects/preliminary-summary-edition";
import { ReadPreliminaryPublicationUseCase } from "../../features/read-preliminary-publication/read-preliminary-publication.use-case";
import { PreliminaryPublicationController } from "./preliminary-publication.controller";

const id = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const edition = sealPreliminarySummaryEdition({ schemaVersion: "preliminary-summary-edition-v1", tenantId: id(1),
  workspaceId: id(2), interestId: id(3), reviewerId: id(4), localDay: "2026-11-26", timezone: "Europe/Kyiv",
  periodStartedAt: "2026-11-25T22:00:00.000Z", periodEndedAt: "2026-11-26T22:00:00.000Z",
  reviewedAt: "2026-12-03T12:00:00.000Z", provenance: "editorially_prepared_preliminary", assessment: "not_jev_assessed",
  coverage: { status: "incomplete", disclosure: "Synthetic incomplete coverage." }, title: "Synthetic",
  claims: [{ text: "Synthetic claim.", supportingLinks: [], citations: [{ feedItemId: id(5), sourceItemId: id(6),
    sourceBindingId: id(7), sourceRevisionSha256: "a".repeat(64), url: "https://example.com/article" }] }] });

describe("candidate preliminary publication HTTP boundary", () => {
  let app: INestApplication;
  let authorize: jest.Mock;
  let execute: jest.Mock;
  beforeEach(async () => {
    authorize = jest.fn().mockResolvedValue({ actorId: id(8), membershipSource: "durable" });
    execute = jest.fn().mockResolvedValue(ok({ kind: "published_preliminary", publicationId: id(9),
      digest: edition.digest, edition: edition.edition }));
    const module = await Test.createTestingModule({ controllers: [PreliminaryPublicationController], providers: [
      { provide: UserWorkspaceRequestAuthorizer, useValue: { authorize } },
      { provide: ReadPreliminaryPublicationUseCase, useValue: { execute } },
    ] }).compile();
    app = module.createNestApplication();
    await app.init();
  });
  afterEach(async () => { await app.close(); });

  it("returns explicitly preliminary editorial content for the authenticated scope without caching", async () => {
    const response = await request(app.getHttpServer()).get(`/preliminary-publications/${id(9)}`)
      .query({ interestId: id(3) }).set("x-tenant-id", id(1)).set("x-workspace-id", id(2))
      .set("authorization", "Bearer token-value").expect(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body).toMatchObject({ kind: "published_preliminary", publicationId: id(9), digest: edition.digest,
      edition: { tenantId: id(1), workspaceId: id(2), interestId: id(3), reviewerId: id(4),
        provenance: "editorially_prepared_preliminary", assessment: "not_jev_assessed", coverage: "incomplete",
        coverageDisclosure: "Synthetic incomplete coverage." } });
    expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ operation: "reader-summaries.read" }));
    expect(execute).toHaveBeenCalledWith({ actorId: id(8), scope: { tenantId: id(1), workspaceId: id(2), interestId: id(3) },
      publicationId: id(9) });
  });

  it("returns not found for an absent scoped publication", async () => {
    execute.mockResolvedValue(ok(null));
    await request(app.getHttpServer()).get(`/preliminary-publications/${id(9)}`).query({ interestId: id(3) })
      .set("x-tenant-id", id(1)).set("x-workspace-id", id(2)).set("authorization", "Bearer token-value").expect(404);
  });

  it("does not invoke the reader for token-only membership", async () => {
    authorize.mockResolvedValue({ actorId: id(8), membershipSource: "token_claim" });
    const controller = app.get(PreliminaryPublicationController);
    await expect(controller.read(id(1), id(2), "Bearer token-value", id(9), id(3)))
      .rejects.toMatchObject({ code: "authorization.denied" });
    expect(execute).not.toHaveBeenCalled();
  });
});
