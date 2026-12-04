import { DomainError, err, type Result } from "@social-monitor/shared-kernel";

import type { PreliminaryPublicationDayReader } from "../../application/contracts/preliminary-publication-reader";
import type { PreliminarySummaryPreviewAccess, PreliminarySummaryScope } from "../../application/contracts/preliminary-summary-preview-access";
import { assertReaderSummaryTimezone } from "../../domain/value-objects/reader-summary-period";
import { exactReaderSummaryWeeklyIdentity, exactReaderSummaryWeeklyUtcDay } from "../../domain/value-objects/reader-summary-weekly-exact-values";
import { readValidatedPreliminaryPublication, validPreliminaryReadScope, type PublishedPreliminarySummary } from
  "./read-preliminary-publication.validation";

/** Exact day lookup remains distinct from generated/certified summary slots. */
export class ReadPreliminaryPublicationDayUseCase {
  constructor(private readonly access: PreliminarySummaryPreviewAccess, private readonly reader: PreliminaryPublicationDayReader) {}

  async execute(input: Readonly<{ actorId: string; scope: PreliminarySummaryScope; localDay: string; timezone: string }> ):
    Promise<Result<PublishedPreliminarySummary | null, DomainError>> {
    try {
      if (!validPreliminaryReadScope(input.actorId, input.scope)) {
        return err(new DomainError("validation.failed", "Invalid preliminary publication request"));
      }
      exactReaderSummaryWeeklyUtcDay(input.localDay);
      exactReaderSummaryWeeklyIdentity(input.timezone, "timezone");
      assertReaderSummaryTimezone(input.timezone);
    } catch { return err(new DomainError("validation.failed", "Invalid preliminary publication request")); }
    const { actorId, localDay, timezone } = input;
    const scope = Object.freeze({ tenantId: input.scope.tenantId, workspaceId: input.scope.workspaceId,
      interestId: input.scope.interestId });
    return readValidatedPreliminaryPublication({ actorId, scope, access: this.access,
      read: () => this.reader.readDay({ actorId, scope, localDay, timezone }),
      matches: (id, edition) => typeof id === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(id) &&
        edition.localDay === localDay && edition.timezone === timezone });
  }
}
