import { runWithTenantDatabaseAccess } from "@social-monitor/platform-persistence";
import { PrismaUserWorkspaceMembershipVerifier } from
  "@social-monitor/identity/adapters/persistence/prisma/prisma-user-workspace-membership.verifier";
import type { PrismaIdentityClient } from "@social-monitor/identity/adapters/persistence/prisma/prisma-identity-client";
import { StaticWorkspaceAuthorizationPolicy } from
  "@social-monitor/identity/adapters/authorization/static-workspace-authorization-policy";
import { DurablePreliminarySummaryAccess } from
  "@social-monitor/summary/interfaces/authorization/preliminary-summary-access";
import { PrismaPreliminarySummaryPreviewSources, type PreliminaryPreviewSqlClient } from
  "@social-monitor/summary/adapters/persistence/prisma/prisma-preliminary-summary-preview-sources";
import { guardRootClientDuringInteractiveTransaction } from
  "../../libs/platform/persistence/src/postgres-runtime-pool-transaction-guard";

it("runs the preview read-only prologue before configuring the tenant guard", async () => {
  const [tenantId, workspaceId, interestId, feedItemId] = Array.from({ length: 4 },
    (_, i) => `00000000-0000-7000-8000-${String(i + 1).padStart(12, "0")}`) as
    [string, string, string, string];
  const calls: unknown[][] = [];
  let membershipPresent = true;
  const tx = {
    $executeRawUnsafe: async (sql: string, ...values: unknown[]): Promise<number> => {
      calls.push([sql, ...values]); return 0;
    },
    $queryRawUnsafe: async (sql: string, ...values: unknown[]): Promise<unknown[]> => {
      calls.push([sql, ...values]); return [];
    },
    membership: { findFirst: async (args: unknown) => {
      calls.push(["membership", args]);
      return membershipPresent ? { role: "MEMBER" } : null;
    } },
  };
  const client = guardRootClientDuringInteractiveTransaction({
    $transaction: async (operation: (client: typeof tx) => Promise<unknown>) => operation(tx),
  });
  const reader = new PrismaPreliminarySummaryPreviewSources(client as unknown as PreliminaryPreviewSqlClient,
    transaction => new DurablePreliminarySummaryAccess(
      new PrismaUserWorkspaceMembershipVerifier(transaction as unknown as PrismaIdentityClient),
      new StaticWorkspaceAuthorizationPolicy(),
    ));
  const result = await runWithTenantDatabaseAccess({ tenantId, workspaceId }, () => reader.read({
    actorId: feedItemId, scope: { tenantId, workspaceId, interestId }, feedItemIds: [feedItemId],
  }));
  expect(result).toEqual({ status: "available", observations: [] });
  expect(calls[0]).toEqual(["SET TRANSACTION READ ONLY, DEFERRABLE"]);
  expect(calls[1]?.[0]).toContain("set_config('social_monitor.tenant_id'");
  expect(calls[1]?.slice(1)).toEqual([tenantId, workspaceId, "false"]);
  expect(calls.some(call => call[0] === "membership")).toBe(true);
  expect(calls.at(-1)?.[0]).toContain("FROM public.reader_preliminary_sources(");
  expect(calls.at(-1)?.[0]).toContain("current_setting('social_monitor.tenant_id', true)=$1::text");
  expect(calls.at(-1)?.[0]).toContain("current_setting('social_monitor.workspace_id', true)=$2::text");
  expect(calls.at(-1)?.[0]).toContain("current_setting('social_monitor.system_access', true)='false'");
  expect(calls.at(-1)?.slice(1)).toEqual([tenantId, workspaceId, interestId, [feedItemId]]);
  membershipPresent = false;
  calls.length = 0;
  const revoked = await runWithTenantDatabaseAccess({ tenantId, workspaceId }, () => reader.read({
    actorId: feedItemId, scope: { tenantId, workspaceId, interestId }, feedItemIds: [feedItemId],
  }));
  expect(revoked).toEqual({ status: "unavailable" });
  expect(calls.some(call => typeof call[0] === "string" && call[0].includes("FROM public.reader_preliminary_sources("))).toBe(false);
});
