import { DomainError, err, ok, type Result } from "@social-monitor/shared-kernel";

import type { PreliminaryPublicationKey } from "../../application/contracts/preliminary-summary-publication";
import { sealPreliminarySummaryEdition, type PreliminarySummaryEdition, type SealedPreliminarySummaryEdition } from
  "../../domain/value-objects/preliminary-summary-edition";

export type PreliminaryPublicationRequest = Readonly<{
  actorId: string; idempotencyKey: string; previewDigest: string; edition: PreliminarySummaryEdition;
}>;

export const preparePreliminaryPublicationRequest = (command: PreliminaryPublicationRequest): Result<
  Readonly<{ key: PreliminaryPublicationKey; sealed: SealedPreliminarySummaryEdition }>, DomainError
> => {
  let sealed: SealedPreliminarySummaryEdition;
  try { sealed = sealPreliminarySummaryEdition(command.edition); } catch {
    return err(new DomainError("validation.failed", "Invalid preliminary edition"));
  }
  if (command.actorId !== sealed.edition.reviewerId) {
    return err(new DomainError("authorization.denied", "Preliminary publication is not authorized"));
  }
  if (typeof command.idempotencyKey !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/u.test(command.idempotencyKey) ||
      typeof command.previewDigest !== "string" || !/^[0-9a-f]{64}$/u.test(command.previewDigest)) {
    return err(new DomainError("validation.failed", "Invalid preliminary publication request"));
  }
  if (command.previewDigest !== sealed.digest) {
    return err(new DomainError("operation.conflict", "Preliminary edition changed after preview"));
  }
  const edition = sealed.edition;
  const key: PreliminaryPublicationKey = Object.freeze({
    actorId: command.actorId,
    scope: Object.freeze({ tenantId: edition.tenantId, workspaceId: edition.workspaceId, interestId: edition.interestId }),
    localDay: edition.localDay, timezone: edition.timezone, idempotencyKey: command.idempotencyKey,
  });
  return ok(Object.freeze({ key, sealed }));
};
