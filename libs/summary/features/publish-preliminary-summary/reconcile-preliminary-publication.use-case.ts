import { DomainError, err, ok, type Result } from "@social-monitor/shared-kernel";

import type {
  PreliminaryPublicationAccess,
  PreliminaryPublicationReceipt,
  PreliminaryPublicationStore,
} from "../../application/contracts/preliminary-summary-publication";
import { preparePreliminaryPublicationRequest, type PreliminaryPublicationRequest } from "./preliminary-publication-request";
import { validPreliminaryPublicationReceipt } from "./publish-preliminary-summary.use-case";

export type PreliminaryReconciliation =
  | Readonly<{ status: "committed" | "withdrawn"; receipt: PreliminaryPublicationReceipt }>
  | Readonly<{ status: "absent" | "unknown" }>;

export class ReconcilePreliminaryPublicationUseCase {
  constructor(private readonly access: PreliminaryPublicationAccess, private readonly store: PreliminaryPublicationStore) {}

  async execute(command: PreliminaryPublicationRequest): Promise<Result<PreliminaryReconciliation, DomainError>> {
    const prepared = preparePreliminaryPublicationRequest(command);
    if (!prepared.ok) return prepared;
    const { key, sealed } = prepared.value;
    let allowed: Awaited<ReturnType<PreliminaryPublicationAccess["check"]>>;
    try { allowed = await this.access.check(key); } catch { return unavailable(); }
    if (allowed === "denied") return denied();
    if (allowed !== "allowed") return unavailable();
    try {
      const result = await this.store.reconcile(key);
      if (result.status === "denied") return denied();
      if (result.status === "unavailable") return unavailable();
      if (result.status === "absent") return ok({ status: "absent" });
      if ((result.status !== "committed" && result.status !== "withdrawn") ||
          !validPreliminaryPublicationReceipt(result.receipt, sealed.digest)) {
        return ok({ status: "unknown" });
      }
      return ok({ status: result.status, receipt: Object.freeze({ publicationId: result.receipt.publicationId,
        editionDigest: result.receipt.editionDigest, provenance: result.receipt.provenance }) });
    } catch {
      return ok({ status: "unknown" });
    }
  }
}

const denied = (): Result<never, DomainError> => err(new DomainError(
  "authorization.denied", "Preliminary publication is not authorized",
));
const unavailable = (): Result<never, DomainError> => err(new DomainError(
  "external.dependency_unavailable", "Preliminary publication is unavailable",
));
