import type { Provider } from "@nestjs/common";
import {
  USER_WORKSPACE_MEMBERSHIP_VERIFIER,
  WORKSPACE_AUTHORIZATION_POLICY,
  type UserWorkspaceMembershipVerifierPort,
  type WorkspaceAuthorizationPolicyPort,
} from "@social-monitor/identity/ports";
import { PrismaUserWorkspaceMembershipVerifier } from
  "@social-monitor/identity/adapters/persistence/prisma/prisma-user-workspace-membership.verifier";
import type { PrismaIdentityClient } from "@social-monitor/identity/adapters/persistence/prisma/prisma-identity-client";

import { PrismaPreliminarySummaryPreviewSources, type PreliminaryPreviewSqlClient } from
  "../../adapters/persistence/prisma/prisma-preliminary-summary-preview-sources";
import type { PrismaSummaryClient } from "../../adapters/persistence/prisma/prisma-summary-client";
import { PreviewPreliminarySummaryUseCase } from "../../features/preview-preliminary-summary/preview-preliminary-summary.use-case";
import { ReadPreliminarySourceReferencesUseCase } from "../../features/read-preliminary-source-references/read-preliminary-source-references.use-case";
import type { PreliminarySummaryPreviewSources } from "../../application/contracts/preliminary-summary-preview-access";
import { DurablePreliminarySummaryAccess } from "../authorization/preliminary-summary-access";
import { SUMMARY_PRISMA_CLIENT } from "./summary-provider-tokens";

export const preliminarySummaryPreviewProviders: readonly Provider[] = [{
  provide: PreviewPreliminarySummaryUseCase,
  inject: [USER_WORKSPACE_MEMBERSHIP_VERIFIER, WORKSPACE_AUTHORIZATION_POLICY, SUMMARY_PRISMA_CLIENT],
  useFactory: (memberships: UserWorkspaceMembershipVerifierPort,
    policy: WorkspaceAuthorizationPolicyPort, client: PrismaSummaryClient | null) =>
    new PreviewPreliminarySummaryUseCase(
      new DurablePreliminarySummaryAccess(memberships, policy),
      previewSources(client, policy),
    ),
}, {
  provide: ReadPreliminarySourceReferencesUseCase,
  inject: [USER_WORKSPACE_MEMBERSHIP_VERIFIER, WORKSPACE_AUTHORIZATION_POLICY, SUMMARY_PRISMA_CLIENT],
  useFactory: (memberships: UserWorkspaceMembershipVerifierPort,
    policy: WorkspaceAuthorizationPolicyPort, client: PrismaSummaryClient | null) =>
    new ReadPreliminarySourceReferencesUseCase(
      new DurablePreliminarySummaryAccess(memberships, policy), previewSources(client, policy),
    ),
}];

const previewSources = (client: PrismaSummaryClient | null,
  policy: WorkspaceAuthorizationPolicyPort): PreliminarySummaryPreviewSources =>
  client === null ? { read: async () => ({ status: "unavailable" }) } :
    new PrismaPreliminarySummaryPreviewSources(client as unknown as PreliminaryPreviewSqlClient, (tx) =>
      new DurablePreliminarySummaryAccess(
        new PrismaUserWorkspaceMembershipVerifier(tx as unknown as PrismaIdentityClient), policy,
      ));
