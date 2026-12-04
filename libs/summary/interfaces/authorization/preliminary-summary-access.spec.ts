import type { UserWorkspaceMembershipVerifierPort, WorkspaceAuthorizationPolicyPort } from "@social-monitor/identity/ports";
import { currentDatabaseAccess } from "@social-monitor/platform-persistence";
import { DomainError, err, ok, tenantId, userId, workspaceId } from "@social-monitor/shared-kernel";

import { DurablePreliminarySummaryAccess } from "./preliminary-summary-access";
import { StaticWorkspaceAuthorizationPolicy } from "@social-monitor/identity/adapters/authorization/static-workspace-authorization-policy";

const tenant = "00000000-0000-7000-8000-000000000001";
const workspace = "00000000-0000-7000-8000-000000000002";
const interest = "00000000-0000-7000-8000-000000000003";
const actor = "00000000-0000-7000-8000-000000000004";
const scope = { tenantId: tenant, workspaceId: workspace, interestId: interest };
const membership = () => ({ tenantId: tenantId(tenant), workspaceId: workspaceId(workspace),
  userId: userId(actor), roles: ["member" as const], source: "durable" as const });

describe("durable preliminary preview access", () => {
  it.each(["preliminary_publications.publish", "preliminary_publications.withdraw"] as const)(
    "requires a current owner/admin membership for %s", async (operation) => {
      for (const role of ["owner", "admin", "member", "viewer"] as const) {
        const verifier: UserWorkspaceMembershipVerifierPort = {
          verify: async () => ({ ...membership(), roles: [role] }),
        };
        const access = new DurablePreliminarySummaryAccess(verifier, new StaticWorkspaceAuthorizationPolicy(), operation);
        expect(await access.check({ actorId: actor, scope })).toBe(
          role === "owner" || role === "admin" ? "allowed" : "denied",
        );
      }
    },
  );

  it("uses current durable membership and existing workspace read policies", async () => {
    const verifier: UserWorkspaceMembershipVerifierPort = { verify: jest.fn(async (input) => {
      expect(input.tokenRoles).toEqual([]);
      expect(currentDatabaseAccess()).toMatchObject({ kind: "tenant", tenantId: tenant, workspaceId: workspace });
      return membership();
    }) };
    const authorize = jest.fn().mockReturnValue(ok(undefined));
    const policy: WorkspaceAuthorizationPolicyPort = { authorize };
    expect(await new DurablePreliminarySummaryAccess(verifier, policy)
      .check({ actorId: actor, scope })).toBe("allowed");
    expect(authorize.mock.calls.map(([request]) => request.action)).toEqual([
      "reader-summaries.read", "feed.read", "interests.read",
    ]);
  });

  it("denies absent, claim-only, mismatched and unauthorized memberships", async () => {
    const policy: WorkspaceAuthorizationPolicyPort = { authorize: () => ok(undefined) };
    const variants = [null, { ...membership(), source: "token_claim" as const },
      { ...membership(), userId: userId("another-user") }, { ...membership(), roles: [] }];
    for (const member of variants) {
      const verifier: UserWorkspaceMembershipVerifierPort = { verify: async () => member };
      expect(await new DurablePreliminarySummaryAccess(verifier, policy)
        .check({ actorId: actor, scope })).toBe("denied");
    }
    const rejectedPolicy: WorkspaceAuthorizationPolicyPort = {
      authorize: () => err(new DomainError("authorization.denied", "denied")),
    };
    expect(await new DurablePreliminarySummaryAccess({ verify: async () => membership() }, rejectedPolicy)
      .check({ actorId: actor, scope })).toBe("denied");
  });

  it("rejects malformed scope before lookup and fails closed on verifier errors", async () => {
    const verifier: UserWorkspaceMembershipVerifierPort = { verify: jest.fn().mockRejectedValue(new Error("private")) };
    const access = new DurablePreliminarySummaryAccess(verifier, { authorize: () => ok(undefined) });
    expect(await access.check({ actorId: actor, scope: { ...scope, interestId: "invalid" } })).toBe("denied");
    expect(verifier.verify).not.toHaveBeenCalled();
    expect(await access.check({ actorId: actor, scope })).toBe("unavailable");
  });
});
