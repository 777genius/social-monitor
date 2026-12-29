import { execFileSync } from "node:child_process";

import { PrismaPreliminaryPublicationDiscoveryCandidates } from "./prisma-preliminary-publication-discovery-candidates";
import type { PreliminaryPreviewSqlClient } from "./prisma-preliminary-summary-preview-sources";

describe("scoped preliminary discovery candidates", () => {
  it("executes production SQL with PostgreSQL RLS, read-only/deferrable isolation, lifecycle exclusions and the sentinel", () => {
    const result = execFileSync(process.execPath, ["-r", "ts-node/register", "-r", "tsconfig-paths/register",
      "libs/summary/adapters/persistence/prisma/preliminary-discovery-pglite.spec-support.ts"], {
      cwd: process.cwd(), encoding: "utf8", timeout: 30_000,
    });
    expect(result).toBe("Scoped discovery PostgreSQL SQL OK");
  }, 35_000);

  it("refuses malformed scope without a transaction and hides database errors", async () => {
    const transaction = jest.fn().mockRejectedValue(new Error("private database detail"));
    const reader = new PrismaPreliminaryPublicationDiscoveryCandidates({ $transaction: transaction } as unknown as PreliminaryPreviewSqlClient);
    const scope = { tenantId: "00000000-0000-7000-8000-000000000001", workspaceId: "00000000-0000-7000-8000-000000000002" };
    expect(await reader.read({ ...scope, workspaceId: "bad" })).toEqual({ status: "unavailable" });
    expect(transaction).not.toHaveBeenCalled();
    expect(await reader.read(scope)).toEqual({ status: "unavailable" });
  });
});
