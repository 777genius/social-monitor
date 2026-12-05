import type { Provider } from "@nestjs/common";
import { USER_WORKSPACE_MEMBERSHIP_VERIFIER, WORKSPACE_AUTHORIZATION_POLICY,
  type UserWorkspaceMembershipVerifierPort, type WorkspaceAuthorizationPolicyPort } from "@social-monitor/identity/ports";

import type { PreliminaryPublicationStore, PreliminaryPublicationWithdrawalStore } from
  "../../application/contracts/preliminary-summary-publication";
import type { PreliminaryPublicationReader, PreliminaryPublicationDayReader } from
  "../../application/contracts/preliminary-publication-reader";
import type { PreliminaryPublicationDiscoveryCandidates } from "../../application/contracts/preliminary-publication-discovery";
import { PrismaPreliminaryPublicationDiscoveryCandidates } from "../../adapters/persistence/prisma/prisma-preliminary-publication-discovery-candidates";
import type { PreliminaryPreviewSqlClient } from "../../adapters/persistence/prisma/prisma-preliminary-summary-preview-sources";
import { DiscoverPreliminaryPublicationsUseCase } from "../../features/discover-preliminary-publications/discover-preliminary-publications.use-case";
import { PrismaPreliminaryPublicationStore } from "../../adapters/persistence/prisma/prisma-preliminary-publication-store";
import { PrismaPreliminaryPublicationReader } from "../../adapters/persistence/prisma/prisma-preliminary-publication-reader";
import type { PreliminaryPublicationSqlClient } from "../../adapters/persistence/prisma/preliminary-publication-sql";
import type { PrismaSummaryClient } from "../../adapters/persistence/prisma/prisma-summary-client";
import { PublishPreliminarySummaryUseCase } from "../../features/publish-preliminary-summary/publish-preliminary-summary.use-case";
import { ReconcilePreliminaryPublicationUseCase } from "../../features/publish-preliminary-summary/reconcile-preliminary-publication.use-case";
import { WithdrawPreliminaryPublicationUseCase } from "../../features/withdraw-preliminary-publication/withdraw-preliminary-publication.use-case";
import { ReadPreliminaryPublicationUseCase } from "../../features/read-preliminary-publication/read-preliminary-publication.use-case";
import { ReadPreliminaryPublicationDayUseCase } from "../../features/read-preliminary-publication/read-preliminary-publication-day.use-case";
import { DurablePreliminarySummaryAccess } from "../authorization/preliminary-summary-access";
import { SUMMARY_PRISMA_CLIENT } from "./summary-provider-tokens";

const PRELIMINARY_STORE = Symbol("PRELIMINARY_STORE");
const PRELIMINARY_READER = Symbol("PRELIMINARY_READER");
const PRELIMINARY_DISCOVERY_CANDIDATES = Symbol("PRELIMINARY_DISCOVERY_CANDIDATES");
type Store = PreliminaryPublicationStore & PreliminaryPublicationWithdrawalStore;
type Reader = PreliminaryPublicationReader & PreliminaryPublicationDayReader;
const authorizationProviders = [USER_WORKSPACE_MEMBERSHIP_VERIFIER, WORKSPACE_AUTHORIZATION_POLICY];

/** Local in-memory runtimes explicitly decline publication; production uses its
 * existing Prisma selector, connection lifecycle and fixed database capabilities. */
export const preliminaryPublicationProviders: readonly Provider[] = [
  { provide: PRELIMINARY_DISCOVERY_CANDIDATES, inject: [SUMMARY_PRISMA_CLIENT],
    useFactory: (client: PrismaSummaryClient | null): PreliminaryPublicationDiscoveryCandidates => client === null
      ? { read: async () => ({ status: "unavailable" }) }
      : new PrismaPreliminaryPublicationDiscoveryCandidates(client as unknown as PreliminaryPreviewSqlClient) },
  { provide: DiscoverPreliminaryPublicationsUseCase,
    inject: [PRELIMINARY_DISCOVERY_CANDIDATES, ReadPreliminaryPublicationDayUseCase],
    useFactory: (candidates: PreliminaryPublicationDiscoveryCandidates, readDay: ReadPreliminaryPublicationDayUseCase) =>
      new DiscoverPreliminaryPublicationsUseCase(candidates, readDay) },
  { provide: PRELIMINARY_STORE, inject: [SUMMARY_PRISMA_CLIENT],
    useFactory: (client: PrismaSummaryClient | null): Store => client === null
      ? { publish: async () => ({ status: "unavailable" }), reconcile: async () => ({ status: "unavailable" }),
        withdraw: async () => ({ status: "unavailable" }) }
      : new PrismaPreliminaryPublicationStore(client as unknown as PreliminaryPublicationSqlClient) },
  { provide: PRELIMINARY_READER, inject: [SUMMARY_PRISMA_CLIENT],
    useFactory: (client: PrismaSummaryClient | null): Reader => client === null
      ? { read: async () => ({ status: "unavailable" }), readDay: async () => ({ status: "unavailable" }) }
      : new PrismaPreliminaryPublicationReader(client as unknown as PreliminaryPublicationSqlClient) },
  { provide: PublishPreliminarySummaryUseCase, inject: [...authorizationProviders, PRELIMINARY_STORE],
    useFactory: (memberships: UserWorkspaceMembershipVerifierPort, policy: WorkspaceAuthorizationPolicyPort, store: Store) =>
      new PublishPreliminarySummaryUseCase(new DurablePreliminarySummaryAccess(memberships, policy,
        "preliminary_publications.publish"), store) },
  { provide: ReconcilePreliminaryPublicationUseCase, inject: [...authorizationProviders, PRELIMINARY_STORE],
    useFactory: (memberships: UserWorkspaceMembershipVerifierPort, policy: WorkspaceAuthorizationPolicyPort, store: Store) =>
      new ReconcilePreliminaryPublicationUseCase(new DurablePreliminarySummaryAccess(memberships, policy,
        "preliminary_publications.publish"), store) },
  { provide: WithdrawPreliminaryPublicationUseCase, inject: [...authorizationProviders, PRELIMINARY_STORE],
    useFactory: (memberships: UserWorkspaceMembershipVerifierPort, policy: WorkspaceAuthorizationPolicyPort, store: Store) =>
      new WithdrawPreliminaryPublicationUseCase(new DurablePreliminarySummaryAccess(memberships, policy,
        "preliminary_publications.withdraw"), store) },
  { provide: ReadPreliminaryPublicationUseCase, inject: [...authorizationProviders, PRELIMINARY_READER],
    useFactory: (memberships: UserWorkspaceMembershipVerifierPort, policy: WorkspaceAuthorizationPolicyPort, reader: Reader) =>
      new ReadPreliminaryPublicationUseCase(new DurablePreliminarySummaryAccess(memberships, policy), reader) },
  { provide: ReadPreliminaryPublicationDayUseCase, inject: [...authorizationProviders, PRELIMINARY_READER],
    useFactory: (memberships: UserWorkspaceMembershipVerifierPort, policy: WorkspaceAuthorizationPolicyPort, reader: Reader) =>
      new ReadPreliminaryPublicationDayUseCase(new DurablePreliminarySummaryAccess(memberships, policy), reader) },
];
