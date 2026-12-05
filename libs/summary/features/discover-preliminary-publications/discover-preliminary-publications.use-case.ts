import { DomainError, err, ok, type Result } from "@social-monitor/shared-kernel";

import type { PreliminaryPublicationAddress, PreliminaryPublicationDiscoveryCandidates,
  PreliminaryPublicationDiscoveryScope } from "../../application/contracts/preliminary-publication-discovery";
import { assertReaderSummaryTimezone } from "../../domain/value-objects/reader-summary-period";
import { exactReaderSummaryWeeklyIdentity, exactReaderSummaryWeeklyUtcDay } from
  "../../domain/value-objects/reader-summary-weekly-exact-values";
import type { ReadPreliminaryPublicationDayUseCase } from "../read-preliminary-publication/read-preliminary-publication-day.use-case";

/** Discovery never prepares or publishes content. Each pointer comes from the
 * existing exact-day reader, including its native ACL and source proof checks.
 * These are separate read snapshots; an addressed read revalidates everything. */
export class DiscoverPreliminaryPublicationsUseCase {
  constructor(private readonly candidates: PreliminaryPublicationDiscoveryCandidates,
    private readonly readDay: ReadPreliminaryPublicationDayUseCase) {}

  async execute(input: Readonly<{ actorId: string; scope: PreliminaryPublicationDiscoveryScope;
    localDay: string; timezone: string }>): Promise<Result<readonly PreliminaryPublicationAddress[], DomainError>> {
    const { actorId, localDay, timezone } = input;
    const scope = Object.freeze({ tenantId: input.scope.tenantId, workspaceId: input.scope.workspaceId });
    if (![actorId, scope.tenantId, scope.workspaceId].every(validId)) {
      return err(new DomainError("validation.failed", "Invalid preliminary discovery request"));
    }
    try {
      exactReaderSummaryWeeklyUtcDay(localDay);
      exactReaderSummaryWeeklyIdentity(timezone, "timezone");
      assertReaderSummaryTimezone(timezone);
    } catch { return err(new DomainError("validation.failed", "Invalid preliminary discovery request")); }

    try {
      const candidates = await this.candidates.read(scope);
      if (candidates.status !== "available") return unavailable();
      const ids = [...candidates.interestIds];
      if (ids.length > 20) return err(new DomainError("validation.failed", "Preliminary discovery supports at most 20 active interests"));
      if (!ids.every(validId) || new Set(ids).size !== ids.length) return unavailable();
      const addresses: PreliminaryPublicationAddress[] = [];
      for (const interestId of ids) {
        const result = await this.readDay.execute({ actorId, scope: { ...scope, interestId }, localDay, timezone });
        // Any denied or unavailable proof refuses the entire optional response;
        // no partial pointers are returned after a native/access failure.
        if (!result.ok) return err(result.error);
        if (result.value !== null) addresses.push(Object.freeze({ interestId,
          publicationId: result.value.publicationId, localDay, timezone, digest: result.value.digest }));
      }
      return ok(Object.freeze(addresses));
    } catch { return unavailable(); }
  }
}

const validId = (value: unknown): value is string => typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value);
const unavailable = (): Result<never, DomainError> => err(new DomainError(
  "external.dependency_unavailable", "Preliminary discovery is unavailable",
));
