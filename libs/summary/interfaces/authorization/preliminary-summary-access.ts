import type {
  UserWorkspaceMembershipVerifierPort,
  WorkspaceAuthorizationPolicyPort,
  WorkspaceAction,
} from "@social-monitor/identity/ports";
import { runWithTenantDatabaseAccess } from "@social-monitor/platform-persistence";
import { tenantId, userId, workspaceId } from "@social-monitor/shared-kernel";

import type { PreliminarySummaryPreviewAccess, PreliminarySummaryScope } from
  "../../application/contracts/preliminary-summary-preview-access";

/**
 * The actor comes from the verified request principal. The selected action
 * distinguishes reading from owner/admin publication and withdrawal. Durable
 * membership is rechecked here; the database admission separately binds current
 * ACL, active interest and visible source revisions to the operation.
 */
export class DurablePreliminarySummaryAccess implements PreliminarySummaryPreviewAccess {
  constructor(
    private readonly memberships: UserWorkspaceMembershipVerifierPort,
    private readonly policy: WorkspaceAuthorizationPolicyPort,
    private readonly operation: WorkspaceAction = "reader-summaries.read",
  ) {}

  async check(params: Readonly<{ actorId: string; scope: PreliminarySummaryScope }> ):
    Promise<"allowed" | "denied" | "unavailable"> {
    try {
      const { actorId, scope } = params;
      if (!validUuid(actorId) || !validUuid(scope.tenantId) ||
          !validUuid(scope.workspaceId) || !validUuid(scope.interestId)) return "denied";
      const tenant = tenantId(scope.tenantId);
      const workspace = workspaceId(scope.workspaceId);
      const actor = userId(actorId);
      return await runWithTenantDatabaseAccess(scope, async () => {
        const membership = await this.memberships.verify({
          tenantId: tenant, workspaceId: workspace, userId: actor, tokenRoles: [],
        });
        if (membership === null || membership.source !== "durable" ||
            membership.tenantId !== tenant || membership.workspaceId !== workspace ||
            membership.userId !== actor || membership.roles.length === 0) return "denied";
        for (const action of [this.operation, "feed.read", "interests.read"] as const) {
          if (!this.policy.authorize({ tenantId: tenant, workspaceId: workspace,
            action, roles: membership.roles }).ok) return "denied";
        }
        return "allowed";
      });
    } catch {
      return "unavailable";
    }
  }
}

const validUuid = (value: unknown): value is string => typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value);
