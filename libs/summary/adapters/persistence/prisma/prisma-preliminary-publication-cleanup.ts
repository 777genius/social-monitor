import { runWithSystemDatabaseAccess, withPrismaWriteRetry } from "@social-monitor/platform-persistence";

import type { PreliminaryPublicationCleanup, PreliminaryPublicationCleanupResult } from
  "../../../application/contracts/preliminary-publication-cleanup";
import { preliminaryRecord, preliminaryUuid, type PreliminaryPublicationSqlClient } from "./preliminary-publication-sql";

/** Uses the existing worker cadence. Its own global cursor includes editions in
 * scopes with no assessments and scopes whose parents have been removed. */
export class PrismaPreliminaryPublicationCleanup implements PreliminaryPublicationCleanup {
  private cursor: string | null = null;
  constructor(private readonly client: PreliminaryPublicationSqlClient) {}

  async cleanup(): Promise<PreliminaryPublicationCleanupResult> {
    const cursor = this.cursor;
    const value = await runWithSystemDatabaseAccess("preliminary edition payload erasure", () =>
      withPrismaWriteRetry(() => this.client.$transaction(async (tx) => {
        await tx.$executeRawUnsafe("SELECT set_config('social_monitor.system_access','true',true)");
        await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '5000ms'");
        const rows = await tx.$queryRawUnsafe<{ result: unknown }[]>(
          "SELECT public.reader_preliminary_cleanup($1::uuid) AS result", cursor,
        );
        if (rows.length !== 1) throw new Error("Invalid preliminary cleanup response");
        return rows[0]!.result;
      }, { isolationLevel: "ReadCommitted", timeout: 10_000, maxWait: 5_000 })));
    if (!preliminaryRecord(value) || typeof value.scanned !== "number" || !Number.isInteger(value.scanned) ||
      value.scanned < 0 || value.scanned > 100 || typeof value.erased !== "number" || !Number.isInteger(value.erased) ||
      value.erased < 0 || value.erased > value.scanned || (value.cursor !== null && !preliminaryUuid(value.cursor))) {
      throw new Error("Invalid preliminary cleanup response");
    }
    // Commit acknowledgement precedes cursor advancement. Retrying a lost ACK
    // only visits already erased rows and cannot revive their payloads.
    this.cursor = value.cursor;
    return { scanned: value.scanned, erased: value.erased };
  }
}
