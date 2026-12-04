import { DomainError, err, ok, type Result } from "@social-monitor/shared-kernel";

import type { PreliminaryPublicationWithdrawal, PreliminaryPublicationWithdrawalAccess,
  PreliminaryPublicationWithdrawalStore, PreliminaryPublicationReceipt } from "../../application/contracts/preliminary-summary-publication";

export type PreliminaryPublicationWithdrawalResult =
  | Readonly<{ status: "withdrawn"; receipt: PreliminaryPublicationReceipt }>
  | Readonly<{ status: "absent" | "unknown" }>;

export class WithdrawPreliminaryPublicationUseCase {
  constructor(private readonly access: PreliminaryPublicationWithdrawalAccess,
    private readonly store: PreliminaryPublicationWithdrawalStore) {}

  async execute(command: PreliminaryPublicationWithdrawal): Promise<Result<PreliminaryPublicationWithdrawalResult, DomainError>> {
    const { actorId, publicationId } = command;
    const { tenantId, workspaceId, interestId } = command.scope;
    if (![actorId, publicationId, tenantId, workspaceId, interestId].every((value) =>
      typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value))) {
      return err(new DomainError("validation.failed", "Invalid preliminary withdrawal"));
    }
    const input = Object.freeze({ actorId, publicationId, scope: Object.freeze({ tenantId, workspaceId, interestId }) });
    try {
      const allowed = await this.access.check(input);
      if (allowed === "denied") return denied();
      if (allowed !== "allowed") return unavailable();
    } catch { return unavailable(); }
    try {
      const result = await this.store.withdraw(input);
      if (result.status === "denied") return denied();
      if (result.status === "unavailable") return unavailable();
      return result.status === "withdrawn" ? ok({ status: "withdrawn", receipt: result.receipt }) : ok({ status: result.status });
    } catch { return ok({ status: "unknown" }); }
  }
}

const denied = (): Result<never, DomainError> => err(new DomainError(
  "authorization.denied", "Preliminary withdrawal is not authorized",
));
const unavailable = (): Result<never, DomainError> => err(new DomainError(
  "external.dependency_unavailable", "Preliminary withdrawal is unavailable",
));
