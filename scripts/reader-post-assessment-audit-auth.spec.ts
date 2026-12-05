import { readerPostAssessmentAuditAuthViolations } from "./lib/reader-post-assessment-audit-auth";

describe("assessment aggregate audit auth matrix contract", () => {
  const operation = { method: "GET", path: "/reader-posts/assessment-audit", action: "feed.read",
    durableMembershipRequired: true, authModes: ["bearer-oidc-jwt"], roles: ["owner", "admin", "member", "viewer"] };
  it("preserves exactly the existing feed roles with durable JWT membership", () => {
    expect(readerPostAssessmentAuditAuthViolations(operation)).toEqual([]);
    expect(readerPostAssessmentAuditAuthViolations({ ...operation, path: "/reader-posts" })).toBeNull();
  });
  it.each([{ action: "reader-summaries.read" }, { apiKeyScope: "read:feed" }, { durableMembershipRequired: false },
    { authModes: ["bearer-oidc-jwt", "workspace-role-dev-test"] }, { roles: ["owner"] },
    { roles: ["owner", "admin", "member", "viewer", "operator"] }])("refuses a changed audit authorization contract %o", bad => {
      expect(readerPostAssessmentAuditAuthViolations({ ...operation, ...bad })?.length).toBeGreaterThan(0);
    });
});
