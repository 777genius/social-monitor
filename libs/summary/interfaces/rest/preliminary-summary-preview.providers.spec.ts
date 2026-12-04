import { Test } from "@nestjs/testing";
import { USER_WORKSPACE_MEMBERSHIP_VERIFIER, WORKSPACE_AUTHORIZATION_POLICY } from "@social-monitor/identity/ports";
import { ok } from "@social-monitor/shared-kernel";

import { PreviewPreliminarySummaryUseCase } from "../../features/preview-preliminary-summary/preview-preliminary-summary.use-case";
import { ReadPreliminarySourceReferencesUseCase } from "../../features/read-preliminary-source-references/read-preliminary-source-references.use-case";
import { preliminarySummaryPreviewProviders } from "./preliminary-summary-preview.providers";
import { SUMMARY_PRISMA_CLIENT } from "./summary-provider-tokens";

describe("preliminary preview dependency wiring", () => {
  it("fails closed without a database reader", async () => {
    const module = await Test.createTestingModule({ providers: [
      ...preliminarySummaryPreviewProviders,
      { provide: USER_WORKSPACE_MEMBERSHIP_VERIFIER, useValue: { verify: async (input: {
        tenantId: string; workspaceId: string; userId: string;
      }) => ({ ...input, roles: ["member"], source: "durable" }) } },
      { provide: WORKSPACE_AUTHORIZATION_POLICY, useValue: { authorize: () => ok(undefined) } },
      { provide: SUMMARY_PRISMA_CLIENT, useValue: null },
    ] }).compile();
    const [tenant, workspace, interest, actor, feed, source, binding] = Array.from({ length: 7 },
      (_, i) => `00000000-0000-7000-8000-${String(i + 1).padStart(12, "0")}`) as
      [string, string, string, string, string, string, string];
    const result = await module.get(PreviewPreliminarySummaryUseCase).execute({ actorId: actor, edition: {
      schemaVersion: "preliminary-summary-edition-v1", tenantId: tenant, workspaceId: workspace,
      interestId: interest, reviewerId: actor, localDay: "2026-11-26", timezone: "Europe/Kyiv",
      periodStartedAt: "2026-11-25T22:00:00.000Z", periodEndedAt: "2026-11-26T22:00:00.000Z",
      reviewedAt: "2026-12-03T12:00:00.000Z", provenance: "editorially_prepared_preliminary",
      assessment: "not_jev_assessed", coverage: { status: "incomplete", disclosure: "Partial." }, title: "Preview",
      claims: [{ text: "Synthetic claim.", supportingLinks: [], citations: [{ feedItemId: feed,
        sourceItemId: source, sourceBindingId: binding, sourceRevisionSha256: "a".repeat(64),
        url: "https://example.com/article" }] }],
    } });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("external.dependency_unavailable");
    const references = await module.get(ReadPreliminarySourceReferencesUseCase).execute({
      actorId: actor, scope: { tenantId: tenant, workspaceId: workspace, interestId: interest }, feedItemIds: [feed],
    });
    expect(references.ok).toBe(false);
    if (!references.ok) expect(references.error.code).toBe("external.dependency_unavailable");
    await module.close();
  });
});
