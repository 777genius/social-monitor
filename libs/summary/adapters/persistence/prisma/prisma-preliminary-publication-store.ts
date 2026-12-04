import type { PreliminaryPublicationKey, PreliminaryPublicationStore, PreliminaryPublicationWithdrawal,
  PreliminaryPublicationWithdrawalStore } from "../../../application/contracts/preliminary-summary-publication";
import { sealPreliminarySummaryEdition, type SealedPreliminarySummaryEdition } from
  "../../../domain/value-objects/preliminary-summary-edition";
import { exactReaderSummaryWeeklyUtcDay } from "../../../domain/value-objects/reader-summary-weekly-exact-values";
import { assertReaderSummaryTimezone } from "../../../domain/value-objects/reader-summary-period";
import { preliminaryPublicationCommand, preliminaryReceipt, preliminaryRecord, preliminaryScope,
  preliminaryUuid, type PreliminaryPublicationSqlClient } from "./preliminary-publication-sql";

export class PrismaPreliminaryPublicationStore implements PreliminaryPublicationStore, PreliminaryPublicationWithdrawalStore {
  constructor(private readonly client: PreliminaryPublicationSqlClient) {}

  async publish(input: Readonly<{ key: PreliminaryPublicationKey; sealed: SealedPreliminarySummaryEdition }>):
    ReturnType<PreliminaryPublicationStore["publish"]> {
    let key: PreliminaryPublicationKey;
    let sealed: SealedPreliminarySummaryEdition;
    try {
      key = snapshotKey(input.key);
      sealed = sealPreliminarySummaryEdition(input.sealed.edition);
      const e = sealed.edition;
      if (sealed.digest !== input.sealed.digest || e.tenantId !== key.scope.tenantId || e.workspaceId !== key.scope.workspaceId ||
        e.interestId !== key.scope.interestId || e.reviewerId !== key.actorId || e.localDay !== key.localDay ||
        e.timezone !== key.timezone) return { status: "conflict" };
    } catch { return { status: "conflict" }; }
    try {
      const result = await preliminaryPublicationCommand(this.client, key.scope, "write", {
        ...key.scope, actorId: key.actorId, localDay: key.localDay, timezone: key.timezone,
        idempotencyKey: key.idempotencyKey, action: "publish", edition: sealed.edition, digest: sealed.digest,
      });
      if (!preliminaryRecord(result)) return { status: "unknown" };
      if (result.status === "published" || result.status === "replayed" || result.status === "withdrawn") {
        const receipt = preliminaryReceipt(result.receipt);
        return receipt?.editionDigest === sealed.digest ? { status: result.status, receipt } : { status: "unknown" };
      }
      if (result.status === "conflict" || result.status === "denied" || result.status === "unavailable") {
        return { status: result.status };
      }
      return { status: "unknown" };
    } catch { return { status: "unknown" }; }
  }

  async reconcile(input: PreliminaryPublicationKey): ReturnType<PreliminaryPublicationStore["reconcile"]> {
    try {
      const key = snapshotKey(input);
      const result = await preliminaryPublicationCommand(this.client, key.scope, "write", {
        ...key.scope, actorId: key.actorId, localDay: key.localDay, timezone: key.timezone,
        idempotencyKey: key.idempotencyKey, action: "reconcile",
      });
      if (!preliminaryRecord(result)) return { status: "unknown" };
      if (result.status === "committed" || result.status === "withdrawn") {
        const receipt = preliminaryReceipt(result.receipt);
        return receipt === null ? { status: "unknown" } : { status: result.status, receipt };
      }
      return { status: result.status === "denied" || result.status === "unavailable" ? result.status : "unknown" };
    } catch { return { status: "unknown" }; }
  }

  async withdraw(input: PreliminaryPublicationWithdrawal): ReturnType<PreliminaryPublicationWithdrawalStore["withdraw"]> {
    try {
      const { actorId, publicationId } = input;
      const scope = preliminaryScope(input.scope);
      if (!preliminaryUuid(actorId) || !preliminaryUuid(publicationId)) return { status: "denied" };
      const result = await preliminaryPublicationCommand(this.client, scope, "write", {
        ...scope, actorId, publicationId, action: "withdraw",
      });
      if (!preliminaryRecord(result)) return { status: "unknown" };
      if (result.status === "withdrawn") {
        const receipt = preliminaryReceipt(result.receipt);
        return receipt?.publicationId === publicationId ? { status: "withdrawn", receipt } : { status: "unknown" };
      }
      return { status: result.status === "absent" || result.status === "denied" || result.status === "unavailable"
        ? result.status : "unknown" };
    } catch { return { status: "unknown" }; }
  }
}

function snapshotKey(input: PreliminaryPublicationKey): PreliminaryPublicationKey {
  const { actorId, localDay, timezone, idempotencyKey } = input;
  const scope = preliminaryScope(input.scope);
  if (!preliminaryUuid(actorId) || typeof idempotencyKey !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/u.test(idempotencyKey)) {
    throw new Error("Invalid preliminary publication key");
  }
  exactReaderSummaryWeeklyUtcDay(localDay);
  assertReaderSummaryTimezone(timezone);
  return Object.freeze({ actorId, scope, localDay, timezone, idempotencyKey });
}
