import { DomainError, err, ok, type Result } from "@social-monitor/shared-kernel";

import type {
  PreliminaryPublicationAccess,
  PreliminaryPublicationReceipt,
  PreliminaryPublicationStore,
} from "../../application/contracts/preliminary-summary-publication";
import { preparePreliminaryPublicationRequest, type PreliminaryPublicationRequest } from "./preliminary-publication-request";

export type PreliminaryPublicationResult =
  | Readonly<{ status: "published" | "replayed" | "withdrawn"; receipt: PreliminaryPublicationReceipt }>
  | Readonly<{ status: "unknown" }>;

/** Caller identity is authenticated upstream; only the store may commit. */
export class PublishPreliminarySummaryUseCase {
  constructor(private readonly access: PreliminaryPublicationAccess, private readonly store: PreliminaryPublicationStore) {}

  async execute(command: PreliminaryPublicationRequest): Promise<Result<PreliminaryPublicationResult, DomainError>> {
    const prepared = preparePreliminaryPublicationRequest(command);
    if (!prepared.ok) return prepared;
    const { key, sealed } = prepared.value;
    let decision: Awaited<ReturnType<PreliminaryPublicationAccess["check"]>>;
    try { decision = await this.access.check(key); } catch { return unavailable(); }
    if (decision === "denied") return denied();
    if (decision !== "allowed") return unavailable();
    try {
      const result = await this.store.publish({ key, sealed });
      if (result.status === "unknown") return ok({ status: "unknown" });
      if (result.status === "denied") return denied();
      if (result.status === "unavailable") return unavailable();
      if (result.status === "paused" || result.status === "conflict") {
        return err(new DomainError("operation.conflict", "Preliminary publication is paused or changed"));
      }
      if ((result.status !== "published" && result.status !== "replayed" && result.status !== "withdrawn") ||
          !validPreliminaryPublicationReceipt(result.receipt, sealed.digest)) return ok({ status: "unknown" });
      return ok({ status: result.status, receipt: Object.freeze({ publicationId: result.receipt.publicationId,
        editionDigest: result.receipt.editionDigest, provenance: result.receipt.provenance }) });
    } catch {
      // An exception may follow a commit; caller must reconcile this exact key.
      return ok({ status: "unknown" });
    }
  }
}

export const validPreliminaryPublicationReceipt = (receipt: PreliminaryPublicationReceipt, digest: string): boolean =>
  receipt !== null && typeof receipt === "object" && typeof receipt.publicationId === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(receipt.publicationId) &&
  receipt.editionDigest === digest && receipt.provenance === "editorially_prepared_preliminary";

const denied = (): Result<never, DomainError> => err(new DomainError(
  "authorization.denied", "Preliminary publication is not authorized",
));
const unavailable = (): Result<never, DomainError> => err(new DomainError(
  "external.dependency_unavailable", "Preliminary publication is unavailable",
));
