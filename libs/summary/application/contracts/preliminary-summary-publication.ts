import type { SealedPreliminarySummaryEdition } from "../../domain/value-objects/preliminary-summary-edition";
import type { PreliminarySummaryScope } from "./preliminary-summary-preview-access";

export type PreliminaryPublicationKey = Readonly<{
  actorId: string;
  scope: PreliminarySummaryScope;
  localDay: string;
  timezone: string;
  idempotencyKey: string;
}>;

export type PreliminaryPublicationReceipt = Readonly<{
  publicationId: string;
  editionDigest: string;
  provenance: "editorially_prepared_preliminary";
}>;

/** Preview/read permission must not imply permission to publish. */
export interface PreliminaryPublicationAccess {
  check(key: PreliminaryPublicationKey): Promise<"allowed" | "denied" | "unavailable">;
}

/**
 * The implementation owns the publication boundary. Each call MUST atomically
 * recheck current scoped authorization, active interest, source revisions and
 * revocation, then persist the edition, scoped idempotency receipt and audit.
 * Any event/projection must preserve provenance and current read authorization.
 * A replay must reauthorize and bind the identical digest; changed input is a
 * conflict. Concurrent submissions for a scope/day/timezone cannot create
 * duplicate active preliminary editions, even with different actors or keys.
 * A preliminary edition cannot silently replace a certified publication.
 * The implementation must never return "published" for a queued job.
 * "unavailable", "paused", "denied" and "conflict" must prove no commit by
 * this call; if an effect may have occurred it must return "unknown".
 * This interface alone is not evidence that any implementation satisfies it.
 */
export interface PreliminaryPublicationStore {
  publish(input: Readonly<{ key: PreliminaryPublicationKey; sealed: SealedPreliminarySummaryEdition }> ): Promise<
    | Readonly<{ status: "published" | "replayed" | "withdrawn"; receipt: PreliminaryPublicationReceipt }>
    | Readonly<{ status: "conflict" | "paused" | "denied" | "unavailable" | "unknown" }>
  >;

  /** Must reauthorize. "absent" requires proof that no prior attempt can commit. */
  reconcile(key: PreliminaryPublicationKey): Promise<
    | Readonly<{ status: "committed" | "withdrawn"; receipt: PreliminaryPublicationReceipt }>
    | Readonly<{ status: "absent" | "denied" | "unavailable" | "unknown" }>
  >;
}

export type PreliminaryPublicationWithdrawal = Readonly<{
  actorId: string; scope: PreliminarySummaryScope; publicationId: string;
}>;

/** Owner/admin authorization for withdrawal, independently of read permission. */
export interface PreliminaryPublicationWithdrawalAccess {
  check(input: Readonly<{ actorId: string; scope: PreliminarySummaryScope }>): Promise<"allowed" | "denied" | "unavailable">;
}

export interface PreliminaryPublicationWithdrawalStore {
  /** Erase the payload, preserve a minimal receipt and never revive its old key. */
  withdraw(input: PreliminaryPublicationWithdrawal): Promise<
    | Readonly<{ status: "withdrawn"; receipt: PreliminaryPublicationReceipt }>
    | Readonly<{ status: "absent" | "denied" | "unavailable" | "unknown" }>
  >;
}
